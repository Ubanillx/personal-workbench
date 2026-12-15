import { Typography } from "antd";

/** 高清图统一显示原始路径或网址，便于核对与复制。 */
export function SampleResourceLink({ value }: { value: string }) {
  const text = value.trim();
  if (!text) return null;
  return (
    <Typography.Text copyable style={{ overflowWrap: "anywhere" }}>
      {text}
    </Typography.Text>
  );
}
