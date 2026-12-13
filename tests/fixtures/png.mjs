import { crc32, deflateSync } from 'node:zlib';
export function png(color = 0) {
  function chunk(name, data) {
    const bytes = Buffer.concat([Buffer.from(name), data]);
    const block = Buffer.alloc(bytes.length + 8);
    block.writeUInt32BE(data.length);
    bytes.copy(block, 4);
    block.writeUInt32BE(crc32(bytes), bytes.length + 4);
    return block;
  }
  const raw = Buffer.alloc(512 * (512 * 3 + 1), color);
  for (let i = 0; i < 512; i++) raw[i * (512 * 3 + 1)] = 0;
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', Buffer.from('00000200000002000802000000', 'hex')),
    chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
