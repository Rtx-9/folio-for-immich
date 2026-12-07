// Streams a ZIP with no compression (photos are already compressed).
// shortcut: no ZIP64, so at most 65535 files and 4 GB; web-size photos stay far below that.
import { crc32 } from 'node:zlib';

function dosDateTime(d = new Date()) {
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
  const date = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  return { time, date };
}

// entries: async iterable of { name, data: Buffer }. Returns false if the visitor went away.
export async function writeZip(res, entries) {
  const { time, date } = dosDateTime();
  const central = [];
  let offset = 0;
  const drained = () =>
    new Promise((resolve) => {
      const done = () => {
        res.off('drain', done);
        res.off('close', done);
        resolve();
      };
      res.on('drain', done);
      res.on('close', done);
    });
  const write = async (buf) => {
    if (!res.write(buf)) await drained();
    return !res.destroyed;
  };

  for await (const { name, data } of entries) {
    const n = Buffer.from(name);
    const crc = crc32(data);
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0);
    head.writeUInt16LE(20, 4); // version needed
    head.writeUInt16LE(0x0800, 6); // names are UTF-8
    head.writeUInt16LE(0, 8); // stored
    head.writeUInt16LE(time, 10);
    head.writeUInt16LE(date, 12);
    head.writeUInt32LE(crc, 14);
    head.writeUInt32LE(data.length, 18);
    head.writeUInt32LE(data.length, 22);
    head.writeUInt16LE(n.length, 26);
    if (!(await write(Buffer.concat([head, n, data])))) return false;
    central.push({ n, crc, size: data.length, offset });
    offset += head.length + n.length + data.length;
  }

  const dir = central.map(({ n, crc, size, offset: at }) => {
    const e = Buffer.alloc(46);
    e.writeUInt32LE(0x02014b50, 0);
    e.writeUInt16LE(20, 4); // made by
    e.writeUInt16LE(20, 6);
    e.writeUInt16LE(0x0800, 8);
    e.writeUInt16LE(0, 10);
    e.writeUInt16LE(time, 12);
    e.writeUInt16LE(date, 14);
    e.writeUInt32LE(crc, 16);
    e.writeUInt32LE(size, 20);
    e.writeUInt32LE(size, 24);
    e.writeUInt16LE(n.length, 28);
    e.writeUInt32LE(at, 42);
    return Buffer.concat([e, n]);
  });
  const dirBuf = Buffer.concat(dir);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(central.length, 8);
  end.writeUInt16LE(central.length, 10);
  end.writeUInt32LE(dirBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  if (!(await write(Buffer.concat([dirBuf, end])))) return false;
  res.end();
  return true;
}
