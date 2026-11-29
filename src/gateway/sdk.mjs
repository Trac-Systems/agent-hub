// SDK 1.32.2 always schedules a timer, even when timeout is Infinity.
// Keep its default for handshakes and discovery, but let the calling agent time tool calls.
export const withOptionalDeadline = Base => class extends Base {
  _setupTimeout(id, timeout, ...options) {
    if (timeout !== Infinity) super._setupTimeout(id, timeout, ...options);
  }
};
