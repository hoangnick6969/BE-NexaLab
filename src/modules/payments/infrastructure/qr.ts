import QRCode from "qrcode";

/** PNG data URL encoded on the server, so the browser does not need the QR payload as a separate secret. */
export function paymentQrDataUrl(text: string) {
  return QRCode.toDataURL(text, { width: 280, margin: 1, errorCorrectionLevel: "M" });
}
