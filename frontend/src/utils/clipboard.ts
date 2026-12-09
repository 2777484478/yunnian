/**
 * 复制文本到剪贴板（带 http 回退）。
 *
 * ⚠️ 不能直接用 navigator.clipboard：
 *
 * 它是**安全上下文专属 API** —— 只在 https、localhost、127.0.0.1 下存在。
 * 平台部署在 http://172.16.1.155:8080，`navigator.clipboard` 是 undefined，
 * 而 `navigator.clipboard?.writeText(x)` 带可选链 —— **什么都不做，也不报错**，
 * 后面的 `message.success('已复制')` 照样弹出来。
 *
 * 用户看到"已复制镜像地址"，粘出来却是上一次剪贴板里的内容
 * （2026-12-09 在「镜像版本 › 平台构建记录 / Harbor 仓库」两处实际发生）。
 *
 * 同样的代码在 Mac 本地 http://127.0.0.1:8080 是正常的（localhost 算安全上下文），
 * 所以本地自测发现不了 —— 这类"只在线上坏"的问题必须考虑运行环境。
 *
 * 回退用 execCommand('copy')：虽然已标记废弃，但它是 http 下**唯一**可用的路径，
 * 主流浏览器目前仍支持。
 */
export async function copyText(text: string): Promise<boolean> {
  if (!text) return false;

  // ① 现代 API：只在安全上下文里存在
  if (window.isSecureContext && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // 权限被拒 / 非用户手势触发 —— 落到回退
    }
  }

  // ② 回退：临时 textarea + execCommand
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    // 必须留在视口内（部分浏览器对 off-screen 元素不选中），但做成不可见
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.top = '0';
    ta.style.left = '0';
    ta.style.width = '1px';
    ta.style.height = '1px';
    ta.style.padding = '0';
    ta.style.border = 'none';
    ta.style.outline = 'none';
    ta.style.boxShadow = 'none';
    ta.style.background = 'transparent';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    ta.setSelectionRange(0, ta.value.length);
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}
