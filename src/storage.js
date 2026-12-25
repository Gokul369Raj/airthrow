export const memoryLimit = 64 * 1024 ** 2;
const previewTypes = new Set([
  "image/jpeg", "image/png", "image/webp", "image/gif", "image/avif",
  "video/mp4", "video/webm", "video/quicktime",
  "audio/mpeg", "audio/mp4", "audio/ogg", "audio/wav", "audio/webm",
  "text/plain",
]);
export const supportsDirectory = () =>
  typeof window.showDirectoryPicker === "function";
export function createStorage() {
  let reserved = 0;
  const plans = new Map();
  const safe = (name) =>
    name
      .replace(/[<>:"/\\|?*\x00-\x1f]/g, "_")
      .replace(/[. ]+$/, "")
      .slice(0, 170) || "received-file";
  async function accept(job, mode) {
    if (mode === "directory") {
      const parent = await window.showDirectoryPicker({ mode: "readwrite" });
      const name =
        "Batchit-" +
        Array.from(crypto.getRandomValues(new Uint8Array(10)), (byte) =>
          byte.toString(16).padStart(2, "0"),
        ).join("");
      const folder = await parent.getDirectoryHandle(name, { create: true });
      plans.set(job.id, { folder, name, index: 0 });
    } else {
      if (job.size + reserved > memoryLimit)
        throw Error(
          "The 64 MiB download buffer is full. Remove finished downloads or choose a folder.",
        );
      const plan = {
        reserved: job.size,
        allocated: 0,
        release: (amount) => {
          reserved -= amount;
        },
      };
      reserved += job.size;
      plans.set(job.id, plan);
    }
  }
  function finish(id) {
    const plan = plans.get(id);
    if (plan?.release) plan.release(plan.reserved - plan.allocated);
    plans.delete(id);
  }
  async function open(file, id) {
    const plan = plans.get(id);
    if (!plan) throw Error("Choose a save method first.");
    const name = safe(file.name);
    const previewType = previewTypes.has(file.type) ? file.type : "";
    if (plan.folder) {
      const filename = ++plan.index + "-" + name;
      const handle = await plan.folder.getFileHandle(filename, {
        create: true,
      });
      let stream;
      try {
        stream = await handle.createWritable();
      } catch (error) {
        await plan.folder.removeEntry(filename).catch(() => {});
        throw error;
      }
      let closed = false;
      return {
        write: (bytes) => stream.write(bytes),
        end: async (ok) => {
          if (closed) return;
          closed = true;
          try {
            if (ok) {
              await stream.close();
              return { name: filename, folder: plan.name };
            }
            await stream.abort();
          } catch (error) {
            await plan.folder.removeEntry(filename).catch(() => {});
            throw error;
          }
          await plan.folder.removeEntry(filename).catch(() => {});
        },
      };
    }
    const parts = [];
    let closed = false;
    plan.allocated += file.size;
    return {
      write: async (bytes) => {
        parts.push(bytes);
      },
      end: async (ok) => {
        if (closed) return;
        closed = true;
        if (!ok) {
          parts.length = 0;
          plan.release(file.size);
          return;
        }
        try {
          const download = new File(parts, name, { type: previewType || "application/octet-stream" });
          const url = URL.createObjectURL(download);
          return {
            name,
            url,
            file: download,
            preview: previewType.split("/")[0],
            release: () => {
              URL.revokeObjectURL(url);
              plan.release(file.size);
            },
          };
        } catch (error) {
          plan.release(file.size);
          throw error;
        } finally {
          parts.length = 0;
        }
      },
    };
  }
  return { accept, finish, open };
}
