import type React from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import { App as AntdApp, Button, Flex, Image, Spin, Typography, Upload } from "antd";
import { DeleteOutlined, InboxOutlined } from "@ant-design/icons";
import { previewableImageSrc } from "./sample-image";

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const ACCEPT = "image/png,image/jpeg,image/webp,image/gif";
const IMAGE_EXTENSION = /\.(?:jpe?g|png|webp|gif)$/iu;
const MIME_EXTENSION: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
};

function withImageExtension(file: File): File {
  if (IMAGE_EXTENSION.test(file.name)) return file;
  const ext = MIME_EXTENSION[file.type];
  return ext ? new File([file], `pasted-${Date.now()}.${ext}`, { type: file.type }) : file;
}

type UploadResponse = {
  ok?: boolean;
  data?: { url?: string };
  error?: { message?: string };
};

export function SampleImageUpload({
  sampleId,
  value = "",
  onChange,
}: {
  sampleId: string | null;
  value?: string;
  onChange?: (value: string) => void;
}): React.ReactElement {
  const { message } = AntdApp.useApp();
  const [uploading, setUploading] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const src = previewableImageSrc(value);
  const raw = value.trim();

  const upload = useCallback(
    async (file: File): Promise<void> => {
      if (!IMAGE_EXTENSION.test(file.name) || (file.type && !file.type.startsWith("image/"))) {
        void message.error("仅支持 JPG / PNG / WebP / GIF 图片");
        return;
      }
      if (file.size > MAX_IMAGE_BYTES) {
        void message.error("图片不能超过 10MB");
        return;
      }
      setUploading(true);
      try {
        const body = new FormData();
        if (sampleId) body.append("sampleId", sampleId);
        body.append("file", file);
        const response = await fetch("/api/samples/image", { method: "POST", body });
        const payload = (await response.json().catch(() => null)) as UploadResponse | null;
        if (!response.ok || !payload?.ok || !payload.data?.url) {
          throw new Error(payload?.error?.message ?? "图片上传失败");
        }
        onChange?.(payload.data.url);
      } catch (error) {
        void message.error(error instanceof Error ? error.message : "图片上传失败");
      } finally {
        setUploading(false);
      }
    },
    [message, onChange, sampleId],
  );

  useEffect(() => {
    const handlePaste = (event: ClipboardEvent) => {
      const root = rootRef.current;
      if (uploading || !root || root.getClientRects().length === 0) return;
      const file = Array.from(event.clipboardData?.items ?? [])
        .filter((item) => item.kind === "file" && item.type.startsWith("image/"))
        .map((item) => item.getAsFile())
        .find((item): item is File => item !== null);
      if (!file) return;
      event.preventDefault();
      void upload(withImageExtension(file));
    };
    document.addEventListener("paste", handlePaste);
    return () => document.removeEventListener("paste", handlePaste);
  }, [upload, uploading]);

  return (
    <div ref={rootRef}>
      <Spin spinning={uploading} description="图片上传中…">
        <Upload.Dragger
          accept={ACCEPT}
          maxCount={1}
          showUploadList={false}
          disabled={uploading}
          beforeUpload={(file) => {
            void upload(file as File);
            return Upload.LIST_IGNORE;
          }}
        >
          {src ? (
            <Flex vertical align="center" gap={8}>
              <span onClick={(event) => event.stopPropagation()}>
                <Image
                  src={src}
                  alt="产品图片预览"
                  width={260}
                  height={140}
                  style={{ objectFit: "contain", borderRadius: 6, background: "var(--ant-color-fill-quaternary, #fafafa)" }}
                  preview={{ mask: "点击预览" }}
                />
              </span>
              <Typography.Text type="secondary">拖拽或粘贴新图片到此处更换，或点击选择图片</Typography.Text>
              <Button
                size="small"
                icon={<DeleteOutlined />}
                disabled={uploading}
                onClick={(event) => {
                  event.stopPropagation();
                  onChange?.("");
                }}
              >
                移除图片
              </Button>
            </Flex>
          ) : (
            <>
              <p className="ant-upload-drag-icon">
                <InboxOutlined />
              </p>
              <p className="ant-upload-text">拖拽产品图片到此处，点击选择图片，或直接粘贴（Ctrl+V）</p>
              <p className="ant-upload-hint">
                {raw ? `当前路径无法直接预览：${raw}` : "支持 JPG / PNG / WebP / GIF，不超过 10MB；复制图片后可直接 Ctrl+V 粘贴"}
              </p>
            </>
          )}
        </Upload.Dragger>
      </Spin>
    </div>
  );
}
