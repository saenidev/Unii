// A last line of defence for persisted text and model-facing tool results.
// Never rewrite the command or edit being approved and executed on a device.
const mask = "[REDACTED]";
const PEM = /-----BEGIN ([A-Z0-9 ]*PRIVATE KEY)-----[\s\S]*?(?:-----END \1-----|$)/g;
const tokens = /\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|tskey-|glpat-|sb_secret_|lin_api_|hf_|shpat_|whsec_|AGE-SECRET-KEY-|ya29\.|npm_|AIza|[rs]k_live_|[rs]k_test_|SG\.|eyJ)[\w+/.=-]{14,}|\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/gi;
// A key of a service not listed: a short lowercase prefix, then a long run of
// mixed letters and digits, as oc_sk_... Names in words joined by _ and record
// IDs of the same shape are not secret. Lookaheads are bounded, so long text stays fast.
const shaped = /(?<![A-Za-z0-9])(?!(?:toolu|msg|req|call|chatcmpl|resp|run|thread|asst|file|item|turn|rs|fc|ws|ctc|ses|session|cred|content|dpl)_)[a-z][a-z0-9]{1,11}(?:[_-][a-z0-9]{1,8}){0,2}[_-](?=\w{0,60}[A-Z])(?=\w{0,60}[a-z])(?=\w{0,40}?[A-Za-z0-9]{14})(?=(?:\w{0,40}?\d){3})\w{24,}/g;
const header = /(\bbearer\s+|\bauthorization\s*:\s*basic\s+)[a-zA-Z0-9_./+=~-]{12,}/gi;
const url = /(\b[a-z][a-z0-9+.-]{1,18}:\/\/[^/\s:@]+:)[^/\s@]+@/gi;
// A tool call is logged as JSON, so its quotes may be escaped, once a nesting:
// a value ends at a quote escaped as its first one is.
const field = /((?<![a-z0-9])(?:api[_ -]?key|access[_ -]?token|refresh[_ -]?token|token|client[_ -]?secret|secret|password|passwd|private[_ -]?key|authorization|session[_-]?(?:cookie|token)|x-api-key)\b(?:\\{0,15}["'])?[ \t]*[:=][ \t]*)(?:(["'])((?:\\.|(?!\2)[^\\\n])*)\2|(\\{1,15}["'])([^\n]*?)(?<!\\)\4|((?:[^\s,;'"&}\]\\]|\\(?!["']))+))/gi;
const link = /((?:\/auth\?t=|[?&](?:signature|key|code|sig|access_token)=))[^\s'"&<>\\]{12,}/gi;
const indicator = /private key|:\/\/|sk-|gh[pousr]_|github_pat_|xox[baprs]-|tskey-|glpat-|sb_secret_|lin_api_|hf_|shpat_|whsec_|AGE-SECRET-KEY-|ya29\.|npm_|AIza|[rs]k_(?:live|test)_|SG\.|eyJ|AKIA|ASIA|bearer|basic|api[_ -]?key|token|secret|passw|private[_-]key|authorization|cookie|\/auth\?t=|[?&](?:signature|key|code|sig)=/i;

export function redact(value: string): string {
  value = value.replace(shaped, mask);
  if (!indicator.test(value)) return value;
  return value.replace(PEM, mask).replace(url, "$1" + mask + "@").replace(tokens, mask)
    .replace(header, "$1" + mask).replace(link, "$1" + mask)
    .replace(field, (whole, prefix, plain, quoted, escaped, nested, bare) => {
      const word = quoted ?? nested ?? bare;
      if (word === mask || word.startsWith("[REDACTED") || /^(?:\$\{?[\w.]+\}?|process\.env\.[\w]+|null|true|false)$/i.test(word))
        return whole;
      if (bare && /^(?:basic|bearer)$/i.test(word)) return whole;
      if (word.length < 6 && !/password|passwd|api[_-]?key/i.test(prefix)) return whole;
      const quote = plain ?? escaped ?? "";
      return prefix + quote + mask + quote;
    });
}

// The command guard's reason, without the code by which the user can override
// it. A model that has the code could approve its own command.
export function guardNote(reason: string): string {
  return redact(reason.split("\n").filter(line => !/allow-once/i.test(line)).join("\n").trim()).slice(0, 2000);
}

export const containsSecret = (s: string) => redact(s) !== s || /-----BEGIN [A-Z ]*PRIVATE KEY/i.test(s);
