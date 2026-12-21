const DRAFT_STATE = Symbol("offerhunt.cowDraftState");
const TARGET_TO_STATE = new WeakMap<object, DraftState>();

interface DraftState<T extends object = object> {
  base: T;
  copy: T | null;
  modified: boolean;
  parent: DraftState | null;
  drafts: Map<PropertyKey, DraftState>;
  proxy: T;
}

function isPlainObjectOrArray(value: unknown): value is Record<PropertyKey, unknown> | unknown[] {
  if (!value || typeof value !== "object") return false;
  if (Array.isArray(value)) return true;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function getDraftState(value: unknown): DraftState | undefined {
  if (!value || typeof value !== "object") return undefined;
  return (value as Record<PropertyKey, unknown>)[DRAFT_STATE] as DraftState | undefined;
}

function latest<T extends object>(state: DraftState<T>): T {
  return state.copy ?? state.base;
}

function prepareCopy<T extends object>(state: DraftState<T>): T {
  if (!state.copy) {
    state.copy = (Array.isArray(state.base) ? state.base.slice() : { ...state.base }) as T;
    for (const [key, child] of state.drafts) {
      (state.copy as Record<PropertyKey, unknown>)[key] = child.proxy;
    }
  }
  return state.copy;
}

function markChanged(state: DraftState): void {
  if (state.modified) return;
  state.modified = true;
  prepareCopy(state);
  if (state.parent) {
    markChanged(state.parent);
  }
}

const proxyHandler: ProxyHandler<object> = {
  get(target, prop) {
    const state = TARGET_TO_STATE.get(target)!;
    if (prop === DRAFT_STATE) return state;

    const source = latest(state);
    const value = Reflect.get(source, prop, source);

    if (typeof value === "function" || !isPlainObjectOrArray(value) || getDraftState(value)) {
      return value;
    }

    if (!Object.prototype.hasOwnProperty.call(source, prop)) {
      return value;
    }

    if (
      state.copy &&
      value !== (state.base as Record<PropertyKey, unknown>)[prop] &&
      !Object.isFrozen(value)
    ) {
      return value;
    }

    const existing = state.drafts.get(prop);
    if (existing && existing.base === value) {
      return existing.proxy;
    }

    const child = createDraftState(value, state);
    state.drafts.set(prop, child);
    if (state.copy) {
      (state.copy as Record<PropertyKey, unknown>)[prop] = child.proxy;
    }
    return child.proxy;
  },

  set(target, prop, value) {
    const state = TARGET_TO_STATE.get(target)!;
    const source = latest(state);
    if (
      Object.prototype.hasOwnProperty.call(source, prop) &&
      Object.is((source as Record<PropertyKey, unknown>)[prop], value)
    ) {
      return true;
    }
    markChanged(state);
    state.drafts.delete(prop);
    (state.copy as Record<PropertyKey, unknown>)[prop] = value;
    return true;
  },

  deleteProperty(target, prop) {
    const state = TARGET_TO_STATE.get(target)!;
    const source = latest(state);
    if (!Object.prototype.hasOwnProperty.call(source, prop)) {
      return true;
    }
    markChanged(state);
    state.drafts.delete(prop);
    return Reflect.deleteProperty(state.copy!, prop);
  },

  has(target, prop) {
    const state = TARGET_TO_STATE.get(target)!;
    return prop in latest(state);
  },

  ownKeys(target) {
    const state = TARGET_TO_STATE.get(target)!;
    return Reflect.ownKeys(latest(state));
  },

  getOwnPropertyDescriptor(target, prop) {
    const state = TARGET_TO_STATE.get(target)!;
    const source = latest(state);
    const desc = Reflect.getOwnPropertyDescriptor(source, prop);
    if (!desc) return undefined;
    if (Array.isArray(target) && prop === "length") {
      return {
        value: (source as unknown as unknown[]).length,
        writable: true,
        enumerable: false,
        configurable: false,
      };
    }
    if ("value" in desc) {
      return { ...desc, configurable: true, writable: true };
    }
    return { ...desc, configurable: true };
  },
};

function createDraftState<T extends object>(base: T, parent: DraftState | null): DraftState<T> {
  // Use an empty mutable shadow target so Proxy invariants hold even when `base` is deeply frozen.
  const shadowTarget = (Array.isArray(base) ? [] : {}) as object;
  const state: DraftState<T> = {
    base,
    copy: null,
    modified: false,
    parent,
    drafts: new Map(),
    proxy: null as unknown as T,
  };
  TARGET_TO_STATE.set(shadowTarget, state);
  state.proxy = new Proxy(shadowTarget, proxyHandler) as unknown as T;
  return state;
}

function finalizeValue(value: unknown): unknown {
  if (!value || typeof value !== "object") return value;
  const state = getDraftState(value);
  if (state) {
    return finalizeDraftState(state);
  }
  if (!isPlainObjectOrArray(value) || Object.isFrozen(value)) {
    return value;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const item = value[i];
      if (item && typeof item === "object") {
        const finalized = finalizeValue(item);
        if (finalized !== item) value[i] = finalized;
      }
    }
    return value;
  }
  const obj = value as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    const child = obj[key];
    if (child && typeof child === "object") {
      const finalized = finalizeValue(child);
      if (finalized !== child) obj[key] = finalized;
    }
  }
  return value;
}

function finalizeDraftState<T extends object>(state: DraftState<T>): T {
  if (!state.modified) {
    return state.base;
  }
  const copy = state.copy!;
  if (Array.isArray(copy)) {
    const baseArr = state.base as unknown as unknown[];
    for (let i = 0; i < copy.length; i++) {
      const item = copy[i];
      if (item && typeof item === "object") {
        if (i < baseArr.length && item === baseArr[i] && !getDraftState(item)) continue;
        copy[i] = finalizeValue(item);
      }
    }
    return copy;
  }
  const copyObj = copy as Record<string, unknown>;
  const baseObj = state.base as Record<string, unknown>;
  for (const key of Object.keys(copyObj)) {
    const val = copyObj[key];
    if (val && typeof val === "object") {
      if (val === baseObj[key] && !getDraftState(val)) continue;
      copyObj[key] = finalizeValue(val);
    }
  }
  return copy;
}

export function createCowDraft<T extends object>(base: T): T {
  return createDraftState(base, null).proxy;
}

export function wasDraftPropertyModified<T extends object>(draft: T, key: keyof T): boolean {
  const state = getDraftState(draft);
  if (!state || !state.modified) return false;
  const child = state.drafts.get(key);
  if (child) return child.modified;
  if (!state.copy) return false;
  const copyVal = (state.copy as Record<PropertyKey, unknown>)[key];
  const baseVal = (state.base as Record<PropertyKey, unknown>)[key];
  const copyChild = getDraftState(copyVal);
  if (copyChild) {
    return copyChild.modified || copyChild.base !== baseVal;
  }
  return !Object.is(copyVal, baseVal);
}

export function finalizeCowDraft<T extends object>(value: T): T {
  return finalizeValue(value) as T;
}
