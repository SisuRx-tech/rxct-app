export function getGeminiRetryMaxAttempts(code) {
  if (code === "busy" || code === "rate_limited") return 4;
  if (code === "provider_error") return 3;
  return 1;
}
