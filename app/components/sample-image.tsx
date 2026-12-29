import type React from "react";
import { Image, Typography } from "antd";
import { PictureOutlined } from "@ant-design/icons";

/** 仅 http(s)、站内路径与 data 图片可在浏览器直接显示；NAS 本机路径仍需复制到文件管理器打开 */
export function previewableImageSrc(value: string): string | null {
  const src = value.trim();
  if (!src) return null;
  return /^(?:https?:\/\/|\/\/|\/|data:image\/)/iu.test(src) ? src : null;
}

export function SampleImageThumb({ value, alt, size = 44 }: { value: string; alt: string; size?: number }): React.ReactElement {
  const src = previewableImageSrc(value);
  if (!src) {
    return (
      <span
        role="img"
        aria-label={`${alt} 暂无产品图片`}
        style={{
          width: size,
          height: size,
          borderRadius: 6,
          background: "var(--ant-color-fill-tertiary, #f5f5f5)",
          color: "var(--ant-color-text-quaternary, #bfbfbf)",
          display: "inline-flex",
          alignItems: "center",
          justifyContent: "center",
          flex: "none",
          fontSize: 18,
        }}
      >
        <PictureOutlined />
      </span>
    );
  }
  return (
    <span style={{ display: "inline-flex", flex: "none" }} onClick={(event) => event.stopPropagation()}>
      <Image src={src} alt={`${alt} 产品图片`} width={size} height={size} style={{ objectFit: "cover", borderRadius: 6 }} />
    </span>
  );
}

export function SampleImagePreview({ value, alt }: { value: string; alt: string }): React.ReactElement {
  const src = previewableImageSrc(value);
  const text = value.trim();
  if (!src) {
    return text ? (
      <Typography.Text copyable style={{ overflowWrap: "anywhere" }}>
        {text}
      </Typography.Text>
    ) : (
      <>—</>
    );
  }
  return (
    <Image
      src={src}
      alt={`${alt} 产品图片`}
      width={260}
      height={170}
      style={{ objectFit: "contain", borderRadius: 6, background: "var(--ant-color-fill-quaternary, #fafafa)" }}
      preview={{ mask: "点击预览" }}
    />
  );
}
