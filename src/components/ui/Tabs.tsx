"use client";

import {
  createContext,
  useContext,
  useId,
  useRef,
  type ButtonHTMLAttributes,
  type HTMLAttributes,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react";

interface TabsContextValue {
  baseId: string;
  value: string;
  onValueChange: (next: string) => void;
  tabListRef: RefObject<HTMLDivElement | null>;
}

const TabsContext = createContext<TabsContextValue | null>(null);

function useTabsContext(componentName: string): TabsContextValue {
  const ctx = useContext(TabsContext);
  if (!ctx) {
    throw new Error(`${componentName} must be used within <Tabs>`);
  }
  return ctx;
}

export interface TabsProps<T extends string = string> {
  value: T;
  onValueChange: (next: T) => void;
  children: ReactNode;
}

export function Tabs<T extends string = string>({
  value,
  onValueChange,
  children,
}: TabsProps<T>) {
  const baseId = useId();
  const tabListRef = useRef<HTMLDivElement | null>(null);

  return (
    <TabsContext.Provider
      value={{
        baseId,
        value,
        onValueChange: (next) => onValueChange(next as T),
        tabListRef,
      }}
    >
      {children}
    </TabsContext.Provider>
  );
}

export interface TabListProps extends HTMLAttributes<HTMLDivElement> {
  "aria-label": string;
  children: ReactNode;
}

export function TabList({ children, ...props }: TabListProps) {
  const { tabListRef } = useTabsContext("TabList");

  return (
    <div ref={tabListRef} role="tablist" {...props}>
      {children}
    </div>
  );
}

export interface TabProps
  extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "value" | "role" | "onClick"> {
  value: string;
  children: ReactNode;
  onClick?: ButtonHTMLAttributes<HTMLButtonElement>["onClick"];
}

export function Tab({
  value,
  children,
  onClick,
  onKeyDown,
  disabled,
  ...props
}: TabProps) {
  const { baseId, value: activeValue, onValueChange, tabListRef } = useTabsContext("Tab");
  const isSelected = activeValue === value;
  const tabId = `${baseId}-tab-${value}`;
  const panelId = `${baseId}-panel-${value}`;

  function handleKeyDown(e: KeyboardEvent<HTMLButtonElement>) {
    onKeyDown?.(e);
    if (e.defaultPrevented) return;

    const key = e.key;
    if (key !== "ArrowLeft" && key !== "ArrowRight" && key !== "Home" && key !== "End") {
      return;
    }

    const tabs = Array.from(
      tabListRef.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]:not([disabled])') ?? [],
    );
    if (tabs.length === 0) return;

    const currentIdx = tabs.indexOf(e.currentTarget);
    if (currentIdx === -1) return;

    e.preventDefault();

    let nextIdx = currentIdx;
    if (key === "ArrowRight") {
      nextIdx = (currentIdx + 1) % tabs.length;
    } else if (key === "ArrowLeft") {
      nextIdx = (currentIdx - 1 + tabs.length) % tabs.length;
    } else if (key === "Home") {
      nextIdx = 0;
    } else if (key === "End") {
      nextIdx = tabs.length - 1;
    }

    const nextTab = tabs[nextIdx];
    if (!nextTab) return;
    nextTab.focus();
    const nextValue = nextTab.dataset.tabValue;
    if (nextValue !== undefined && nextValue !== activeValue) {
      onValueChange(nextValue);
    }
  }

  return (
    <button
      {...props}
      type="button"
      role="tab"
      id={tabId}
      data-tab-value={value}
      aria-selected={isSelected}
      aria-controls={panelId}
      tabIndex={isSelected ? 0 : -1}
      disabled={disabled}
      onClick={(e) => {
        onClick?.(e);
        if (!e.defaultPrevented && value !== activeValue) {
          onValueChange(value);
        }
      }}
      onKeyDown={handleKeyDown}
    >
      {children}
    </button>
  );
}

export interface TabPanelProps extends HTMLAttributes<HTMLDivElement> {
  value: string;
  children?: ReactNode;
  /** Keep children mounted when inactive (defaults to false so inactive iframes/views don't render). */
  keepMounted?: boolean;
  /** Let caller manage visibility via CSS classes (e.g. responsive layouts) instead of the HTML hidden attribute. */
  controlledVisibility?: boolean;
}

export function TabPanel({
  value,
  children,
  keepMounted = false,
  controlledVisibility = false,
  ...props
}: TabPanelProps) {
  const { baseId, value: activeValue } = useTabsContext("TabPanel");
  const isSelected = activeValue === value;
  const tabId = `${baseId}-tab-${value}`;
  const panelId = `${baseId}-panel-${value}`;

  return (
    <div
      {...props}
      role="tabpanel"
      id={panelId}
      aria-labelledby={tabId}
      hidden={controlledVisibility ? undefined : !isSelected}
    >
      {isSelected || keepMounted || controlledVisibility ? children : null}
    </div>
  );
}
