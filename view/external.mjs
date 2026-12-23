// 把文件交给别处打开（先由模块核对并给出绝对路径，再打开）：资源页和独立窗口共用这一套串行、作废和「打开得慢」的逻辑。
// 同一时刻只允许一个 coda.open 在途，在途期间的新意图合并到最新一次；cancel() 递增序号并清空待执行的意图，
// 换会话、换根目录、换文件、关预览时调用，旧请求晚完成或晚失败都不再碰页面。
// address(path) → Promise<{ path }>（绝对路径）；open(absolutePath, task) → Promise，开什么由页面决定；fallback(task, error)：请求仍有效时失败了才调用，由页面决定怎么办。
// hint：页面底部的提示（hint.mjs）。
export const SLOW_MS = 400;

export function createExternalOpener({ address, open, fallback, hint }) {
  let seq = 0, busy = false, queued = null;
  let live = null; // 还有效、还没结果的那次请求的 task
  let settle = () => {}; // 停掉它的计时、收起它的慢提示
  const done = () => { live = null; settle(); };
  const cancel = () => { seq++; queued = null; done(); };
  // 从点的那一下算起（含排队等前一个），到时还没结果就提示，一直留到有结果。
  function watch(path) {
    let dismiss = null;
    const timer = setTimeout(() => { dismiss = hint.show(`正在打开 ${path.slice(path.lastIndexOf('/') + 1)}…`, { warn: false, ms: Infinity }); }, SLOW_MS);
    return () => { clearTimeout(timer); dismiss?.(); };
  }
  async function drain(first) {
    busy = true;
    let current = first;
    try {
      while (current) {
        const { task, mine } = current;
        current = null;
        if (mine === seq) {
          try {
            const { path } = await address(task.path);
            if (mine === seq) await open(path, task);
            if (mine === seq) done();
          } catch (error) {
            if (mine === seq) { done(); fallback(task, error); }
          }
        }
        if (queued) {
          current = queued;
          queued = null;
        }
      }
    } finally {
      busy = false;
    }
  }
  return {
    cancel,
    // 请求打开 task（{ path, target?, chosen?, ... }）：先作废之前的，再排队，返回 true。
    // 同一个文件、同一种方式（target）的请求还有效且没结果时不重开，返回 false；中间用户在菜单里选过（chosen）就记在它上面。
    request(task) {
      if (live && live.path === task.path && live.target === task.target) {
        live.chosen ||= task.chosen;
        return false;
      }
      cancel();
      live = task;
      settle = watch(task.path);
      const next = { task, mine: seq };
      if (busy) queued = next;
      else drain(next);
      return true;
    },
  };
}
