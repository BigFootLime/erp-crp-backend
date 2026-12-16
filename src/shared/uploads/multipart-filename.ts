// Multipart filename parameters without a charset are read as Latin-1 by
// Busboy. Browsers send UTF-8 bytes. Only undo one lossless decoding pass.
export function multipartFilename(value: string): string {
  if (!/[\u00c2-\u00f4][\u0080-\u00bf]/u.test(value) || /[^\u0000-\u00ff]/u.test(value)) return value;
  const bytes = Buffer.from(value, "latin1");
  const decoded = bytes.toString("utf8");
  if (decoded.includes("\ufffd") || !Buffer.from(decoded, "utf8").equals(bytes)) return value;
  return decoded;
}
