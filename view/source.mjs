// 预览的内容从哪来（docs/design/phase-5.md 第 7 节）：预览、富文本和 3D 要地址时只问来源，不自己拼。这里是页内那一种：读块和口令经模块，文件经流式服务。
//
// 一个来源：
//   read(path, offset) → Promise<块>，mtimeMs 为 null 表示不知道修改时间。
//   media(path) → Promise<{ size, mtimeMs, files, … }>，files 为 null 表示给不出地址，整个回答原样交给 3D 查看器。没有这项能力时 media 是 null。
//   blob(path, signal) → Promise<Blob>，整份读进内存；只有标签页那一种有（图片用）。
//   files：能当场给地址的来源才有；没有的，富文本正文挂上、确实有本地图片时才经 media 取。
//   resolve(path, relative, fragment) → 写在 path 这个文件里的相对目标，不认返回 null。relative 已经解码，可能带 ..；
//     fragment 是链接里 # 后面的部分，只有链接给。返回值交给 files 和 openRelative，要保留文件名结尾（按它认图片）。
// 地址对象 files：url(target, version) 是 target 的地址，原样使用；dir(target) 是 target 所在目录的地址，3D 加载器按它找伴随文件。
import { encodeServicePath, joinRelative, serviceUrl } from './protocol.mjs';

const dirOf = path => (path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '');

// 页内的相对目标：接在文件所在目录后面，出了工作目录就不认。
export const joinBeside = (path, relative) => joinRelative(dirOf(path), relative);

// 一个文件所在目录的地址，带结尾的斜杠：gltf 的 .bin、贴图和 obj 的 .mtl 按相对路径接在它后面。
export const directoryUrl = (token, path) => {
  const dir = dirOf(path);
  return `coda-view://service/media/${token}/${dir ? `${encodeServicePath(dir)}/` : ''}`;
};

export const pageFiles = token => ({ url: (path, version) => serviceUrl(token, path, version), dir: path => directoryUrl(token, path) });

export function pageSource({ read, media = null }) {
  return {
    read,
    media: media && (async path => {
      const granted = await media(path);
      return { ...granted, files: granted.token === null ? null : pageFiles(granted.token) };
    }),
    resolve: joinBeside,
  };
}
