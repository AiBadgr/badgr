/** Byte sizes and their plain-text form, shared so every message and memory estimate uses one definition. */
export const MIB = 1024 ** 2;
export const GIB = 1024 ** 3;

/** "4.2 GB" for a byte count, in MB below 0.1 GB so a small download never reads as "0.0 GB". */
export const gb = (bytes) => (bytes > 0 && bytes < GIB / 10 ? `${Math.ceil(bytes / MIB)} MB` : `${(bytes / GIB).toFixed(1)} GB`);
