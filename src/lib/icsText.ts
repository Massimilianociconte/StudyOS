// Helper puri per testo, codifica UTF-8 e folding RFC 5545 (§3.1) dei file iCalendar (.ics).

/** Caratteri di controllo che non possono stare in una riga del file (il tab sì). */
export const CONTROL_CHARS = /[\u0000-\u0008\u000a-\u001f\u007f]/g;

/** Testo per il file: a capo di ogni tipo (anche un CR da solo) → \n, gli altri caratteri di controllo tolti. */
export const escapeText = (value: string) =>
  value
    .replace(/\r\n|\r|\n/g, "\n")
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "")
    .replace(/\\/g, "\\\\")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,")
    .replace(/\n/g, "\\n");

/**
 * Testo di un file .ics da byte: le righe piegate (a capo seguito da spazio o tab, RFC 5545 §3.1) si uniscono
 * prima di leggere l'UTF-8, così una piega in mezzo a un carattere di più byte non lo rompe.
 */
export const decodeIcsBytes = (bytes: Uint8Array) => {
  const out = new Uint8Array(bytes.length);
  let size = 0;
  for (let index = 0; index < bytes.length; index += 1) {
    const byte = bytes[index];
    if (byte === 13 || byte === 10) {
      const next = byte === 13 && bytes[index + 1] === 10 ? index + 2 : index + 1;
      if (bytes[next] === 32 || bytes[next] === 9) {
        index = next;
        continue;
      }
    }
    out[size] = byte;
    size += 1;
  }
  return new TextDecoder("utf-8").decode(out.subarray(0, size)).replace(/^﻿/, "");
};

export const unescapeText = (value: string) => value.replace(/\\([\\;,nN])/g, (_match, char: string) => (char === "n" || char === "N" ? "\n" : char));

/** Piega le righe a 75 ottetti (RFC 5545 §3.1) senza spezzare caratteri multibyte. */
export const foldLine = (line: string) => {
  const encoder = new TextEncoder();
  if (encoder.encode(line).length <= 75) return line;
  const parts: string[] = [];
  let current = "";
  let bytes = 0;
  for (const char of line) {
    const size = encoder.encode(char).length;
    const limit = parts.length ? 74 : 75; // le righe di continuazione iniziano con uno spazio
    if (bytes + size > limit) {
      parts.push(current);
      current = "";
      bytes = 0;
    }
    current += char;
    bytes += size;
  }
  parts.push(current);
  return parts.join("\r\n ");
};
