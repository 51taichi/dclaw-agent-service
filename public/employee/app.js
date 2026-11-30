const token = new URLSearchParams(location.search).get("token") || "";
const els = Object.fromEntries([...document.querySelectorAll("[id]")].map((node) => [node.id, node]));
let access = null;

async function request(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: { "Content-Type": "application/json", ...options.headers },
    body: options.body && typeof options.body !== "string" ? JSON.stringify(options.body) : options.body
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || "请求失败，请稍后重试");
  return data;
}

function render() {
  els.workspaceName.textContent = access.workspaceName || "";
  els.personName.textContent = access.personName || "智能员工";
  els.personTitle.textContent = access.personTitle || "个人中台";
  els.avatarFallback.textContent = (access.personName || "员").slice(0, 1);
  if (access.avatarUrl) {
    els.personAvatar.src = access.avatarUrl;
    els.personAvatar.hidden = false;
    els.avatarFallback.hidden = true;
  }
  els.formTitle.textContent = access.activated ? "登录个人中台" : "首次设置密码";
  els.formHint.textContent = access.activated ? "输入个人密码后继续" : "密码至少 8 位，设置后此链接将作为登录入口";
  els.confirmField.hidden = access.activated;
  els.confirmPassword.required = !access.activated;
  els.password.autocomplete = access.activated ? "current-password" : "new-password";
  els.submitButton.textContent = access.activated ? "登录" : "设置密码并进入";
  els.authCard.hidden = false;
  els.password.focus();
}

async function bootstrap() {
  if (!token) throw new Error("个人中台链接不完整，请联系管理员重新获取");
  const result = await request(`/api/employee/auth/access/${encodeURIComponent(token)}`);
  access = result.access;
  localStorage.setItem("dclaw:employee-access-url", location.href);
  localStorage.setItem(`dclaw:employee-access:${access.personId}`, location.href);
  render();
}

async function submit(event) {
  event.preventDefault();
  els.formError.hidden = true;
  const password = els.password.value;
  if (!access.activated && password !== els.confirmPassword.value) {
    els.formError.textContent = "两次输入的密码不一致";
    els.formError.hidden = false;
    return;
  }
  els.submitButton.disabled = true;
  try {
    await request(access.activated ? "/api/employee/auth/login" : "/api/employee/auth/activate", {
      method: "POST",
      body: { token, password }
    });
    location.replace(`/console/?person=${encodeURIComponent(access.personId)}`);
  } catch (error) {
    els.formError.textContent = error.message;
    els.formError.hidden = false;
  } finally {
    els.submitButton.disabled = false;
  }
}

els.authForm.addEventListener("submit", submit);
bootstrap().catch((error) => {
  els.invalidMessage.textContent = error.message;
  els.invalidCard.hidden = false;
});
