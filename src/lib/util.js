// Errors whose message is safe to show in Discord. Anything else is logged and replaced by a generic message.
export class UserError extends Error {
  constructor(message) { super(message); this.name = "UserError"; }
}
export const userMessage = error =>
  error instanceof UserError ? error.message : "Something went wrong on my side. Please try again in a moment.";
export const code = value => `\`${String(value).replace(/`/g, "'")}\``;
export const isSnowflake = value => /^\d{17,20}$/.test(String(value ?? ""));
// A UserError with an HTTP status for the dashboard API.
export class HttpError extends UserError {
  constructor(message, status = 400) { super(message); this.name = "HttpError"; this.status = status; }
}
