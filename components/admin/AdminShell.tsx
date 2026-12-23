"use client";

import React, { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Menu } from "lucide-react";
import { SIDEBAR_COOKIE } from "@/lib/adminSidebar";

/**
 * Admin console frame: top bar with the menu button, a sidebar that slides in
 * and out, and the page.
 *
 * - Wide screens (lg+): the page moves over to make room. Open or closed is
 *   kept in a cookie, so the server renders it right and it never flickers.
 * - Small screens: starts closed and slides over the page; picking a link,
 *   tapping outside or Escape closes it.
 *
 * Bars fixed to the bottom of a page follow the sidebar with
 * `left-0 lg:left-[var(--admin-sidebar)]`.
 */

const WIDE = "(min-width: 64rem)"; // Tailwind's lg

function subscribeWide(onChange: () => void) {
  const query = window.matchMedia(WIDE);
  query.addEventListener("change", onChange);
  return () => query.removeEventListener("change", onChange);
}

const cookieListeners = new Set<() => void>();
function subscribeCookie(onChange: () => void) {
  cookieListeners.add(onChange);
  return () => {
    cookieListeners.delete(onChange);
  };
}
function readOpen(): boolean {
  return !document.cookie.split("; ").includes(`${SIDEBAR_COOKIE}=0`);
}
function saveOpen(open: boolean) {
  document.cookie = `${SIDEBAR_COOKIE}=${open ? "1" : "0"}; path=/admin; max-age=31536000; samesite=lax`;
  cookieListeners.forEach((notify) => notify());
}

export default function AdminShell({
  initialOpen,
  brand,
  sidebar,
  children,
}: {
  initialOpen: boolean;
  brand: React.ReactNode;
  sidebar: React.ReactNode;
  children: React.ReactNode;
}) {
  const wide = useSyncExternalStore(subscribeWide, () => window.matchMedia(WIDE).matches, () => true);
  const wideOpen = useSyncExternalStore(subscribeCookie, readOpen, () => initialOpen);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const menuButton = useRef<HTMLButtonElement>(null);

  const open = wide ? wideOpen : drawerOpen;
  const toggle = () => (wide ? saveOpen(!wideOpen) : setDrawerOpen(!drawerOpen));

  useEffect(() => {
    if (wide || !drawerOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      setDrawerOpen(false);
      menuButton.current?.focus();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [wide, drawerOpen]);

  return (
    <div
      style={{ "--admin-sidebar": wideOpen ? "16rem" : "0px" } as React.CSSProperties}
      className="min-h-screen bg-[#090b10] text-[#e8ecf4] font-sans antialiased"
    >
      <header className="sticky top-0 z-40 flex h-16 items-center gap-3 border-b border-[#1a202c] bg-[#0d1117] px-4">
        <button
          ref={menuButton}
          type="button"
          onClick={toggle}
          aria-label={open ? "Close menu" : "Open menu"}
          aria-expanded={open}
          aria-controls="admin-sidebar"
          className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl text-[#94a3b8] transition-colors hover:bg-[#161c28] hover:text-white focus:outline-none focus-visible:ring-2 focus-visible:ring-purple-400"
        >
          <Menu className="h-5 w-5" aria-hidden="true" />
        </button>
        {brand}
      </header>

      {/* Dims the page behind the drawer (small screens only). */}
      <div
        aria-hidden="true"
        onClick={() => setDrawerOpen(false)}
        className={`fixed inset-0 top-16 z-30 bg-black/60 transition-opacity duration-200 motion-reduce:transition-none lg:hidden ${
          drawerOpen ? "opacity-100" : "pointer-events-none opacity-0"
        }`}
      />

      {/* `invisible` while closed keeps its links out of the Tab order. */}
      <aside
        id="admin-sidebar"
        onClick={(e) => {
          if ((e.target as HTMLElement).closest("a")) setDrawerOpen(false);
        }}
        className={`fixed bottom-0 left-0 top-16 z-30 flex w-64 flex-col border-r border-[#1a202c] bg-[#0d1117] transition-[translate,visibility] duration-200 ease-out motion-reduce:transition-none ${
          drawerOpen ? "visible translate-x-0" : "invisible -translate-x-full"
        } ${wideOpen ? "lg:visible lg:translate-x-0" : "lg:invisible lg:-translate-x-full"}`}
      >
        {sidebar}
      </aside>

      <main className="min-w-0 p-4 transition-[margin] duration-200 ease-out motion-reduce:transition-none sm:p-8 lg:ml-[var(--admin-sidebar)]">
        <div className="mx-auto max-w-7xl space-y-8">{children}</div>
      </main>
    </div>
  );
}
