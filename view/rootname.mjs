// 根目录的名字，两处共用：「⋯」菜单最上面一行、iPhone 系统返回的路径。
// 普通目录是路径的最后一段；worktree 会话（模块从 Coda 的项目列表取到了 project，项目名，默认是原仓库的文件夹名）写成 `<项目名> worktree-<编号>`，中间是空格。
// 编号是 worktree 目录名为 UUID 时的前 4 位，否则整个目录名。Coda 的 worktree 目录以 UUID 命名，只显示目录名认不出项目。
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const baseName = path => path.split('/').filter(Boolean).pop() ?? path;
export const tagOf = name => (UUID.test(name) ? name.slice(0, 4) : name);

export const rootLabel = root => (root.project ? `${root.project} worktree-${tagOf(baseName(root.path))}` : baseName(root.path));
