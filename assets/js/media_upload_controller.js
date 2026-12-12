import { Controller } from "@hotwired/stimulus";
import Sortable from "sortablejs";

export default class extends Controller {
  uploadUrl = "/media/upload";
  reorderUrl = "/media/reorder";
  deleteUrlTemplate = "/media/ID_PLACEHOLDER";
  editUrlTemplate = "/media/ID_PLACEHOLDER/edit";

  static targets = [
    "input",
    "previewList",
    "mediaIds",
    "dropzone",
    "albumId",
    "tempKey",
    "modal",
    "modalContent",
    "errorBox",
  ];

  static values = {
    test: String,
    albumId: Number,
    tempKey: String,
    csrf: String,
    context: String,
    initialImages: Array,
    autoSave: Boolean,
    imageVariants: Array,
    editableAltTextLocales: String,
    // Diese Werte kommen aus der MediaDashboardConfig (PHP)
    maxFiles: Number,
    maxFileSize: Number,
    minWidth: Number,
    minHeight: Number,
    allowedMimeTypes: Array,
    // Picked images are converted to JPEG of at most this size (longest side) before the upload
    maxImageSize: { type: Number, default: 2560 },
    imageQuality: { type: Number, default: 0.85 },
    translations: Object,
    badgeText: { type: String, default: "Hauptbild" },
  };

  _modal = null;
  _modalContent = null;
  _errorTimeout = null;

  connect() {
    this.initSortable();
    this.renderInitialImages();

    if (this.hasModalTarget) {
      this._modal = this.modalTarget;
      this._modalContent = this.modalContentTarget;

      // Modal Teleport (ans Ende vom Body)
      document.body.appendChild(this._modal);

      this.boundSubmitEdit = this.submitEdit.bind(this);
      this._modalContent.addEventListener("submit", this.boundSubmitEdit);

      this.boundHandleModalClick = this.handleModalClick.bind(this);
      this._modal.addEventListener("click", this.boundHandleModalClick);
    }
  }

  disconnect() {
    if (this._modal) {
      if (this.boundSubmitEdit) {
        this._modalContent.removeEventListener("submit", this.boundSubmitEdit);
      }
      if (this.boundHandleModalClick) {
        this._modal.removeEventListener("click", this.boundHandleModalClick);
      }
      this._modal.remove();
    }
  }

  // --- UI Helpers ---

  initSortable() {
    // A second connect must not attach a second Sortable (it would save the order twice).
    if (Sortable.get(this.previewListTarget)) return;

    new Sortable(this.previewListTarget, {
      animation: 150,
      ghostClass: "opacity-50",
      draggable: ".kmm-photo-item",
      onEnd: () => {
        this.updateState();
        if (this.autoSaveValue) this.saveOrder();
      },
    });
  }

  renderInitialImages() {
    // Idempotent: a second connect (e.g. two Stimulus apps on the same page, or a reconnect after a
    // Turbo cache restore) must not render the same photo again. Photos already in the list are skipped.
    const rendered = new Set(
      Array.from(this.previewListTarget.querySelectorAll(".kmm-photo-item"), (item) => item.dataset.mediaId)
    );
    const missing = this.initialImagesValue.filter((image) => !rendered.has(String(image.id)));

    if (missing.length > 0) {
      missing.forEach((image) => this.addImageToDOM(image));
      this.updateState();
    }
  }

  showError(message) {
    if (this.hasErrorBoxTarget) {
      this.errorBoxTarget.innerText = message;
      this.errorBoxTarget.classList.remove("kmm-hidden");

      if (this._errorTimeout) clearTimeout(this._errorTimeout);
      this._errorTimeout = setTimeout(() => {
        this.errorBoxTarget.classList.add("kmm-hidden");
      }, 5000);
    } else {
      alert(message);
    }
  }

  // --- Events ---

  onDropzoneClick(e) {
    // Check if the max files limit is already reached
    const currentCount =
      this.previewListTarget.querySelectorAll(".kmm-photo-item").length;

    if (this.maxFilesValue > 0 && currentCount >= this.maxFilesValue) {
      const t = this.translationsValue || {};
      const errorMsg =
        t.errorMaxFiles || `Maximal ${this.maxFilesValue} Bilder erlaubt.`;

      this.showError(errorMsg);

      // Stop here so the file chooser window never opens
      return;
    }

    this.inputTarget.click();
  }
  
  onFileChange(e) {
    this.handleFiles(e.target.files);
  }
  onDragOver(e) {
    e.preventDefault();
    this.dropzoneTarget.classList.add("kmm-drag-over");
  }
  onDragLeave(e) {
    e.preventDefault();
    this.dropzoneTarget.classList.remove("kmm-drag-over");
  }
  onDrop(e) {
    e.preventDefault();
    this.onDragLeave(e);
    this.handleFiles(e.dataTransfer.files);
  }

  // --- Core Logic: Validation & Upload ---

  /**
   * True for files that may be an image the browser can decode. HEIC/HEIF files often arrive
   * without a MIME type (e.g. Chrome on Windows), so the file extension is checked as well.
   */
  isImageCandidate(file) {
    return (
      file.type.startsWith("image/") ||
      /\.(heic|heif|jpe?g|png|webp|gif|avif)$/i.test(file.name)
    );
  }

  /**
   * Validates the file that will actually be uploaded, i.e. the converted JPEG
   * (ICU placeholders: {name}, {type}, {size}, {limit}).
   *
   * @param {File} file the converted file
   * @param {string} originalName name of the file the user picked, shown in messages
   */
  validateFile(file, originalName = file.name) {
    const t = this.translationsValue || {};

    // 1. MIME type check
    if (
      this.hasAllowedMimeTypesValue &&
      this.allowedMimeTypesValue.length > 0
    ) {
      if (!this.allowedMimeTypesValue.includes(file.type)) {
        this.showFileTypeError(file.type);
        return false;
      }
    }

    // 2. File size check
    if (this.maxFileSizeValue > 0) {
      const sizeInMb = file.size / (1024 * 1024);
      if (sizeInMb > this.maxFileSizeValue) {
        const msg = t.errorFileSize
          ? t.errorFileSize
              .replace("{name}", originalName)
              .replace("{size}", sizeInMb.toFixed(1))
              .replace("{limit}", this.maxFileSizeValue)
          : `File "${originalName}" is too large.`;
        this.showError(msg);
        return false;
      }
    }
    return true;
  }

  showFileTypeError(type) {
    const t = this.translationsValue || {};
    const typeToShow = type || "?";
    this.showError(
      t.errorFileType
        ? t.errorFileType.replace("{type}", typeToShow)
        : `File type ${typeToShow} is not allowed.`,
    );
  }

  /**
   * Main upload flow: every image is first decoded, scaled down and converted to JPEG in the
   * browser; only the result is validated (type, size) and uploaded. Large camera photos and
   * HEIC/HEIF files from iPhones therefore pass, as long as the browser can decode them.
   */
  async handleFiles(files) {
    const fileArray = Array.from(files);
    const t = this.translationsValue || {};

    // 1. Batch validation: maximum number of images
    const currentCount =
      this.previewListTarget.querySelectorAll(".kmm-photo-item").length;
    if (
      this.maxFilesValue > 0 &&
      currentCount + fileArray.length > this.maxFilesValue
    ) {
      this.showError(
        t.errorMaxFiles || `Maximal ${this.maxFilesValue} Bilder erlaubt.`,
      );
      this.inputTarget.value = "";
      return;
    }

    // 2. One file at a time
    for (const file of fileArray) {
      // A. Only images can be converted
      if (!this.isImageCandidate(file)) {
        this.showFileTypeError(file.type);
        continue;
      }

      // B. Placeholder (asynchronous work starts here)
      const tempId = Math.random().toString(36).substring(7);
      this.createLoadingPlaceholder(tempId);

      try {
        // C. Decode, scale down and convert to JPEG
        let converted;
        try {
          converted = await this.convertToJpeg(
            file,
            this.maxImageSizeValue,
            this.imageQualityValue,
          );
        } catch (err) {
          console.warn("Image could not be decoded:", file.name, err);
          this.removePlaceholder(tempId);
          this.showError(
            t.errorUnsupportedFormat
              ? t.errorUnsupportedFormat.replace("{name}", file.name)
              : `"${file.name}": your browser cannot convert this format. Please save the photo as JPG.`,
          );
          continue;
        }

        // D. Resolution check on the original (correctly oriented) dimensions
        if (this.minWidthValue > 0 || this.minHeightValue > 0) {
          if (
            converted.width < this.minWidthValue ||
            converted.height < this.minHeightValue
          ) {
            const msg =
              t.errorMinResolution ||
              `Bild zu klein (min. ${this.minWidthValue}x${this.minHeightValue})`;
            this.showError(msg);
            this.removePlaceholder(tempId);
            continue;
          }
        }

        // E. Type and size of the file that is actually uploaded
        if (!this.validateFile(converted.file, file.name)) {
          this.removePlaceholder(tempId);
          continue;
        }

        // F. FormData & upload
        const formData = new FormData();
        formData.append("file", converted.file);
        formData.append("context", this.contextValue);
        formData.append("autoSave", this.autoSaveValue ? "1" : "0");
        if (!this.autoSaveValue) formData.append("tempKey", this.tempKeyValue);
        if (this.hasAlbumIdValue && this.albumIdValue)
          formData.append("albumId", this.albumIdValue);

        // Send the entire array of objects as a single JSON string
        if (this.hasImageVariantsValue && this.imageVariantsValue.length > 0) {
          formData.append(
            "imageVariants",
            JSON.stringify(this.imageVariantsValue),
          );
        }

        const response = await fetch(this.uploadUrl, {
          method: "POST",
          headers: {
            "X-Requested-With": "XMLHttpRequest",
            "X-CSRF-TOKEN": this.csrfValue,
          },
          body: formData,
        });

        if (!response.ok) throw new Error("Server Error");

        const result = await response.json();
        this.removePlaceholder(tempId);

        if (result.id) {
          if (result.albumId) {
            this.albumIdValue = result.albumId;
            if (this.hasAlbumIdTarget)
              this.albumIdTarget.value = result.albumId;
          }
          this.addImageToDOM(result);
          this.updateState();
          if (this.autoSaveValue) this.saveOrder();
        }
      } catch (err) {
        console.error("Upload Error:", err);
        this.removePlaceholder(tempId);
        const errorMsg = t.errorUpload
          ? t.errorUpload.replace("{name}", file.name)
          : `Fehler: ${file.name}`;
        this.showError(errorMsg);
      }
    }
    this.inputTarget.value = "";
  }
  // --- DOM Manipulation ---

  addImageToDOM(imageData, prepend = false) {
    const div = document.createElement("div");
    div.className = "kmm-photo-item";
    div.dataset.mediaId = imageData.id;

    let url = imageData.previewUrl || imageData.url;

    div.innerHTML = `
            <img src="${url}" class="kmm-preview-image" alt="Preview">
            <div class="badge-container"></div>
            <button type="button" data-action="click->media-upload#removeImage" class="kmm-delete-btn" title="Entfernen">
                <svg fill="none" stroke="currentColor" viewBox="0 0 24 24" stroke-width="2"><path stroke-linecap="round" stroke-linejoin="round" d="M6 18L18 6M6 6l12 12"></path></svg>
            </button>
            <button type="button" data-action="click->media-upload#edit" data-media-id="${imageData.id}" class="kmm-edit-btn" title="Bearbeiten">
                 <svg fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2"><path stroke-linecap="round" stroke-linejoin="round" d="M15.232 5.232l3.536 3.536m-2.036-5.036a2.5 2.5 0 113.536 3.536L6.5 21.036H3v-3.572L16.732 3.732z" /></svg>
            </button>
        `;

    if (prepend)
      this.previewListTarget.insertAdjacentElement("afterbegin", div);
    else this.previewListTarget.insertAdjacentElement("beforeend", div);
  }

  removeImage(e) {
    const t = this.translationsValue || {};
    if (!confirm(t.confirmDelete || "Bild wirklich entfernen?")) return;

    const item = e.target.closest(".kmm-photo-item");
    const mediaId = item.dataset.mediaId;

    item.remove();
    this.updateState();

    if (this.autoSaveValue && mediaId) this.deleteRemote(mediaId);
  }

  async saveOrder() {
    const ids = Array.from(
      this.previewListTarget.querySelectorAll(".kmm-photo-item"),
    )
      .map((el) => el.dataset.mediaId)
      .filter(Boolean);

    if (ids.length === 0) return;

    try {
      await fetch(this.reorderUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Requested-With": "XMLHttpRequest",
          "X-CSRF-TOKEN": this.csrfValue,
        },
        body: JSON.stringify({ ids: ids }),
      });
    } catch (err) {
      console.error("Reorder failed", err);
    }
  }

  async deleteRemote(id) {
    const url = this.deleteUrlTemplate.replace("ID_PLACEHOLDER", id);
    try {
      await fetch(url, {
        method: "DELETE",
        headers: {
          "X-Requested-With": "XMLHttpRequest",
          "X-CSRF-TOKEN": this.csrfValue,
        },
      });
    } catch (err) {
      this.showError("Löschen auf dem Server fehlgeschlagen.");
    }
  }

  updateState() {
    const ids = [];
    const items = Array.from(this.previewListTarget.children).filter((el) =>
      el.classList.contains("kmm-photo-item"),
    );

    items.forEach((item, index) => {
      if (item.dataset.mediaId) {
        ids.push(item.dataset.mediaId);
        this.updateMainBadge(item, index === 0);
      }
    });

    const currentCount = items.length;
    if (this.maxFilesValue > 0 && currentCount >= this.maxFilesValue) {
      this.dropzoneTarget.style.opacity = "0.5";
      this.dropzoneTarget.style.cursor = "not-allowed";
    } else {
      this.dropzoneTarget.style.opacity = "1";
      this.dropzoneTarget.style.cursor = "pointer";
    }

    if (this.hasMediaIdsTarget) this.mediaIdsTarget.value = ids.join(",");
  }

  updateMainBadge(item, isMain) {
    const badgeContainer = item.querySelector(".badge-container");
    if (!badgeContainer) return;
    badgeContainer.innerHTML = "";

    // NEW: Only apply "Main Image" logic if more than one file is allowed
    // If maxFiles is 1, we don't need a badge or a special border.
    if (isMain && this.maxFilesValue !== 1) {
      item.classList.add("kmm-main-image-border");
      const badge = document.createElement("div");
      badge.className = "kmm-main-image-badge";
      badge.innerText =
        this.translationsValue?.badgeText || this.badgeTextValue;
      badgeContainer.appendChild(badge);
    } else {
      item.classList.remove("kmm-main-image-border");
    }
  }

  createLoadingPlaceholder(tempId) {
    const div = document.createElement("div");
    div.id = `temp-${tempId}`;
    div.className = "kmm-photo-item";
    div.innerHTML = `<svg class="kmm-placeholder-spin" xmlns="http://www.w3.org/2000/svg" width="1em" height="1em" viewBox="0 0 24 24"><path fill="currentColor" d="M12 3.5a8.5 8.5 0 1 0 8.5 8.5a.75.75 0 0 1 1.5 0c0 5.523-4.477 10-10 10S2 17.523 2 12S6.477 2 12 2a.75.75 0 0 1 0 1.5"/></svg>`;
    this.previewListTarget.insertAdjacentElement("beforeend", div);
  }

  removePlaceholder(tempId) {
    document.getElementById(`temp-${tempId}`)?.remove();
  }

  /**
   * Decodes an image with its EXIF orientation applied. createImageBitmap with
   * imageOrientation "from-image" is tried first; browsers that reject the option or the
   * format fall back to an <img>, which applies the orientation by default as well.
   * Rejects when the browser cannot decode the file (e.g. HEIC in Chrome on Windows).
   *
   * @returns {Promise<{source: CanvasImageSource, width: number, height: number, release: Function}>}
   */
  async decodeImage(file) {
    if (typeof window.createImageBitmap === "function") {
      try {
        const bitmap = await window.createImageBitmap(file, {
          imageOrientation: "from-image",
        });
        return {
          source: bitmap,
          width: bitmap.width,
          height: bitmap.height,
          release: () => bitmap.close?.(),
        };
      } catch (err) {
        // Fall back to <img> below.
      }
    }

    const url = URL.createObjectURL(file);
    try {
      const img = new Image();
      await new Promise((resolve, reject) => {
        img.onload = resolve;
        img.onerror = () => reject(new Error("Image could not be decoded."));
        img.src = url;
      });
      if (!img.naturalWidth || !img.naturalHeight) {
        throw new Error("Image has no dimensions.");
      }
      return {
        source: img,
        width: img.naturalWidth,
        height: img.naturalHeight,
        release: () => URL.revokeObjectURL(url),
      };
    } catch (err) {
      URL.revokeObjectURL(url);
      throw err;
    }
  }

  /**
   * Converts an image to JPEG, scaled down to maxSize on the longest side (never up). Transparent areas become
   * white. The result carries no EXIF data: the orientation is baked into the pixels.
   *
   * @returns {Promise<{file: File, width: number, height: number}>} width/height of the original
   */
  async convertToJpeg(file, maxSize, quality) {
    const image = await this.decodeImage(file);
    const canvas = document.createElement("canvas");
    try {
      const scale = Math.min(
        1,
        maxSize / Math.max(image.width, image.height),
      );
      canvas.width = Math.max(1, Math.round(image.width * scale));
      canvas.height = Math.max(1, Math.round(image.height * scale));

      const ctx = canvas.getContext("2d");
      ctx.fillStyle = "#fff";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(image.source, 0, 0, canvas.width, canvas.height);

      const blob = await new Promise((resolve) =>
        canvas.toBlob(resolve, "image/jpeg", quality),
      );
      if (!blob) throw new Error("Canvas could not be encoded.");

      const baseName = file.name.replace(/\.[^/.]+$/, "") || "image";
      return {
        file: new File([blob], `${baseName}.jpg`, { type: "image/jpeg" }),
        width: image.width,
        height: image.height,
      };
    } finally {
      image.release();
      // Free the canvas memory right away (iOS Safari has a tight total canvas budget).
      canvas.width = 0;
      canvas.height = 0;
    }
  }

  // --- Modal (Edit) ---

  async edit(event) {
    event.preventDefault();
    const mediaId = event.currentTarget.dataset.mediaId;
    if (!mediaId) return;

    let url = this.editUrlTemplate.replace("ID_PLACEHOLDER", mediaId);
    const params = new URLSearchParams();
    params.append("t", Date.now());
    if (this.editableAltTextLocalesValue)
      params.append("locales", this.editableAltTextLocalesValue);
    url += "?" + params.toString();

    this._modal.classList.remove("kmm-hidden");
    this._modalContent.innerHTML = `<div style="display:flex; justify-content:center; padding:3rem;"><svg class="kmm-placeholder-spin" xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24"><path fill="currentColor" d="M12 3.5a8.5 8.5 0 1 0 8.5 8.5a.75.75 0 0 1 1.5 0c0 5.523-4.477 10-10 10S2 17.523 2 12S6.477 2 12 2a.75.75 0 0 1 0 1.5"/></svg></div>`;

    try {
      const response = await fetch(url, {
        headers: { "X-Requested-With": "XMLHttpRequest" },
      });
      this._modalContent.innerHTML = await response.text();
      const input = this._modalContent.querySelector(
        "input:not([type='hidden'])",
      );
      if (input) input.focus();
    } catch (e) {
      this._modalContent.innerHTML = "Fehler beim Laden.";
    }
  }

  async submitEdit(event) {
    event.preventDefault();
    const form = event.target;
    const submitBtn = form.querySelector('button[type="submit"]');
    if (submitBtn) {
      submitBtn.disabled = true;
      submitBtn.innerText = "Speichern...";
    }

    try {
      const response = await fetch(form.action, {
        method: form.method,
        body: new FormData(form),
        headers: { "X-Requested-With": "XMLHttpRequest" },
      });
      if (
        response.ok &&
        response.headers.get("content-type")?.includes("application/json")
      ) {
        this.updateItemInDOM(await response.json());
        this.closeModal();
      } else {
        this._modalContent.innerHTML = await response.text();
      }
    } catch (e) {
      if (submitBtn) submitBtn.innerText = "Fehler";
    } finally {
      if (submitBtn) submitBtn.disabled = false;
    }
  }

  updateItemInDOM(data) {
    const item = this.previewListTarget.querySelector(
      `.kmm-photo-item[data-media-id="${data.id}"]`,
    );
    if (!item) return;
    const img = item.querySelector(".kmm-preview-image");
    if (img && data.alt !== undefined) img.alt = data.alt;
    item.style.boxShadow = "0 0 0 4px #22c55e";
    setTimeout(() => (item.style.boxShadow = ""), 1000);
  }

  handleModalClick(event) {
    if (
      event.target.closest('[data-action*="closeModal"]') ||
      event.target.classList.contains("kmm-modal-backdrop")
    ) {
      this.closeModal();
    }
  }

  closeModal() {
    this._modal.classList.add("kmm-hidden");
    this._modalContent.innerHTML = "";
  }
}
