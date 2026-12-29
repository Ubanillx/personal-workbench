# 登录和退出

用户通过登录表单进入跟单推进并可退出工作台。

## Sub-features

`login` 检查密码错误、登录落点、当前身份和退出。

## How to get to it (user POV)

打开 `/login?redirectTo=/orders`，退出在右上角。

## Driving it with Playwright

Preconditions: 使用临时成员 memberA，浏览器为新上下文。

- **执行** 在根目录运行 `npm run verify:workbench`，按上方用例 ID 查看报告。
- **操作** 在「用户名」「密码」提交一次错误值，看到「用户名或密码不正确」且当前身份返回 401。
- **核验** 提交夹具凭据后进入 `/orders`，核对当前账号。点击「退出」回到登录页并再次得到 401。

## Gotchas

输入框截图遮罩，错误提示和退出页面都要留证。
