<?php

declare(strict_types=1);

namespace Kmergen\MediaBundle\Service;

use Doctrine\ORM\EntityManagerInterface;
use Kmergen\MediaBundle\Entity\Media;
use Kmergen\MediaBundle\Entity\MediaAlbum;
use Psr\Log\LoggerInterface;
use Symfony\Component\Filesystem\Filesystem;
use Symfony\Component\Filesystem\Path;
use Symfony\Component\HttpKernel\KernelInterface;

class MediaDeleteService
{
    private string $publicDir;

    public function __construct(
        private readonly EntityManagerInterface $em,
        private readonly KernelInterface $kernel,
        private readonly Filesystem $filesystem,
        private readonly LoggerInterface $logger,
    ) {
        $this->publicDir = Path::join($kernel->getProjectDir(), 'public');
    }

    /**
     * Deletes a single Media entity and its files on disk.
     * Passing $flush = false allows callers (such as batch deletes or finalize()) to flush once at the end.
     */
    public function deleteMedia(Media $media, bool $flush = true): void
    {
        $album = $media->getAlbum();
        $url = $media->getUrl();

        if (null !== $url && '' !== $url) {
            // 1. Resolve filesystem path (expected structure: public/uploads/{albumId}/{mediaId}/image.jpg)
            $fullPath = Path::join($this->publicDir, $url);
            $directoryToDelete = dirname($fullPath);

            // Safety check: only delete the parent directory when its name matches the media ID,
            // preventing accidental removal of a shared uploads directory in a flat layout.
            $folderName = basename($directoryToDelete);

            if ((string) $media->getId() === $folderName) {
                try {
                    if ($this->filesystem->exists($directoryToDelete)) {
                        $this->filesystem->remove($directoryToDelete);
                        $this->logger->info("Deleted media directory: {$directoryToDelete}");
                    }
                } catch (\Exception $e) {
                    // Log and continue so the database entry is still removed (avoids broken links).
                    $this->logger->error("Failed to delete media files: {$e->getMessage()}");
                }
            } else {
                // Fallback for flat layouts: remove only the file itself, never its parent directory.
                try {
                    if ($this->filesystem->exists($fullPath)) {
                        $this->filesystem->remove($fullPath);
                        $this->logger->info("Deleted media file only (unsafe dir structure): {$fullPath}");
                    }
                } catch (\Exception $e) {
                    $this->logger->error("Failed to delete media file: {$e->getMessage()}");
                }
            }
        }

        // 2. Remove from album collection and database
        $album?->removeMedium($media);
        $this->em->remove($media);

        if ($flush) {
            if (null !== $album) {
                $this->reindexAlbum($album, [$media]);
            }
            $this->em->flush();
        }
    }

    /**
     * @param list<Media> $mediaEntities
     */
    public function deleteMultipleMedia(array $mediaEntities): void
    {
        $albums = [];

        foreach ($mediaEntities as $media) {
            $album = $media->getAlbum();
            if (null !== $album) {
                $albums[spl_object_id($album)] = $album;
            }
            // Defer flush until the end for batch performance
            $this->deleteMedia($media, false);
        }

        foreach ($albums as $album) {
            $this->reindexAlbum($album, $mediaEntities);
        }

        $this->em->flush();
    }

    /**
     * Keeps permanent media positions contiguous starting at 0 after a deletion.
     *
     * @param list<Media> $removed Media entities scheduled for removal in the current unit of work
     */
    private function reindexAlbum(MediaAlbum $album, array $removed = []): void
    {
        $remaining = $this->em->getRepository(Media::class)->findBy(
            ['album' => $album, 'tempKey' => null],
            ['position' => 'ASC', 'id' => 'ASC'],
        );

        $position = 0;
        foreach ($remaining as $item) {
            if (\in_array($item, $removed, true)) {
                continue;
            }
            $item->setPosition($position++);
        }
    }
}
