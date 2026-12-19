/** Byte sizes and their plain-text form, shared so every message and memory estimate uses one definition. */
export const MIB = 1024 ** 2;
export const GIB = 1024 ** 3;

/** "4.2 GB" for a byte count. */
export const gb = (bytes) => `${(bytes / GIB).toFixed(1)} GB`;
