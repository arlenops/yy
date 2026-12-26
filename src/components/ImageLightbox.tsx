import { useEffect } from "react";
import { Download, X } from "lucide-react";

interface ImageLightboxProps {
  src: string;
  onSave: () => void;
  onClose: () => void;
}

export function ImageLightbox({ src, onSave, onClose }: ImageLightboxProps) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div
      className="yc-lightbox"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="yc-lightbox-toolbar">
        <button type="button" className="yc-lightbox-btn" onClick={onSave}>
          <Download size={15} /> 保存图片
        </button>
        <button type="button" className="yc-lightbox-btn" onClick={onClose} aria-label="关闭预览">
          <X size={16} />
        </button>
      </div>
      <img src={src} alt="图片预览" className="yc-lightbox-img" />
    </div>
  );
}
