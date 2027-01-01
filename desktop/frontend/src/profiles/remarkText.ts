// Exact renderer counterpart of internal/profiledb/remark.go. These are
// conservative syntax checks, not secret detection or a promise that a
// string is non-sensitive. Keep accepted text exact (no trim/normalization).
export const MAX_REMARK_RUNES=500;
const syntax=[
  /(?:^|[^A-Za-z0-9_])(?:https?|ftp|sftp|file|mailto|wss?|ssh|data|javascript|about|chrome)[:：]/iu,
  /(?:^|[^A-Za-z0-9_])[A-Za-z]:[^\p{Zs}\t\n:]/iu,
  /(?:^|[^A-Za-z0-9_.-])(?:[A-Za-z0-9-]+\.)+(?:[A-Za-z]{2,63}|xn--[A-Za-z0-9-]+)(?:$|[^A-Za-z0-9_-])/iu,
  /(?:^|[^0-9.])(?:[0-9]{1,3}\.){3}[0-9]{1,3}(?:$|[^0-9.])/u,
  /(?:^|[^A-Za-z0-9_])(?:pass(?:word|wd|phrase)?|pwd|pin|otp|2fa|totp|(?:access[ _-]*|refresh[ _-]*)?token|(?:api|private)[ _-]*key|(?:client[ _-]*)?secret|authorization|auth|user(?:name)?|login|e-?mail|cookie|session(?:[ _-]*id)?|credentials?|账号|帐号|用户名|账户|登录|密码|口令|令牌|密钥|秘钥|验证码|凭据|会话|пароль|логин|токен|секрет|ключ|куки|сессия|учётные данные|учетные данные)["']?[\p{Zs}\t\n]*[:=：＝]/iu,
  /(?:^|[^A-Za-z0-9_])bearer[\p{Zs}\t]+[A-Za-z0-9_.+-]{1,}/iu,
  /-----BEGIN[ \t]+[A-Za-z0-9 ]*KEY-----/iu,
];
export function validRemarkText(value:unknown):value is string{
  if(typeof value!=='string'||value.length>MAX_REMARK_RUNES*2||Array.from(value).length>MAX_REMARK_RUNES||/[@\/\\＠／＼]/u.test(value))return false;
  if(/[\p{Cc}\p{Cf}\p{Cs}]/u.test(value.replace(/[\n\t]/g,'')))return false;
  return !syntax.some(pattern=>pattern.test(value));
}
