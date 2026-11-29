// One place for the UI lib: Preact 11 + hooks + htm, vendored (see page/vendor/LICENSE-*).
import { h, render, Fragment } from '../vendor/preact.mjs';
import htm from '../vendor/htm.mjs';
export { useState, useEffect, useMemo, useRef, useCallback, useLayoutEffect } from '../vendor/hooks.mjs';
export const html = htm.bind(h);
export { h, render, Fragment };
