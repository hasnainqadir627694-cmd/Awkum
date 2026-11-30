import React, { Component, ErrorInfo, ReactNode } from 'react';
import { AlertTriangle, RefreshCw, Trash2 } from 'lucide-react';

interface Props {
  children: ReactNode;
}

interface State {
  hasError: boolean;
  error: Error | null;
}

const CHUNK_RELOAD_GUARD_KEY = 'awkum_chunk_reload_ts';

function isDynamicChunkLoadError(error: Error | null): boolean {
  const msg = String(error?.message || '').toLowerCase();
  return (
    msg.includes('failed to fetch dynamically imported module') ||
    msg.includes('importing a module script failed') ||
    msg.includes('error loading dynamically imported module') ||
    msg.includes('loading chunk')
  );
}

export class ErrorBoundary extends Component<Props, State> {
  public state: State = {
    hasError: false,
    error: null,
  };

  public static getDerivedStateFromError(error: Error): State {
    return { hasError: true, error };
  }

  public componentDidCatch(error: Error, errorInfo: ErrorInfo) {
    console.error('[AWKUM ClassHub ErrorBoundary caught error]:', error, errorInfo);
    if (typeof window !== 'undefined' && isDynamicChunkLoadError(error)) {
      try {
        const lastReloadTs = Number(sessionStorage.getItem(CHUNK_RELOAD_GUARD_KEY) || '0');
        const now = Date.now();
        if (now - lastReloadTs > 15000) {
          sessionStorage.setItem(CHUNK_RELOAD_GUARD_KEY, String(now));
          const clearSwCaches =
            'caches' in window
              ? caches.keys().then((names) => Promise.all(names.map((n) => caches.delete(n))))
              : Promise.resolve();
          clearSwCaches.finally(() => {
            window.location.reload();
          });
        }
      } catch {
        // Ignore storage restrictions
      }
    }
  }

  private handleReload = () => {
    try {
      sessionStorage.removeItem(CHUNK_RELOAD_GUARD_KEY);
    } catch {}
    window.location.reload();
  };

  private handleResetCache = async () => {
    try {
      localStorage.clear();
      sessionStorage.clear();
      if ('caches' in window) {
        const names = await caches.keys();
        await Promise.all(names.map((name) => caches.delete(name)));
      }
    } catch (e) {}
    window.location.href = '/';
  };

  public render() {
    if (this.state.hasError) {
      return (
        <div className="min-h-screen bg-[#F8F0E5] text-[#38271C] flex flex-col items-center justify-center p-6 selection:bg-[#493222] selection:text-[#FFF9F1]">
          <div className="max-w-md w-full bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl p-6 sm:p-8 shadow-xl text-center space-y-5">
            <div className="w-16 h-16 bg-[#FDF0ED] border border-[#F5C2C1] rounded-2xl flex items-center justify-center mx-auto text-[#C84B31]">
              <AlertTriangle className="w-8 h-8" />
            </div>

            <div className="space-y-2">
              <h1 className="text-xl font-bold text-[#38271C]">AWKUM ClassHub Recovery</h1>
              <p className="text-xs text-[#806A56] leading-relaxed">
                An unexpected interface state occurred. The system has automatically isolated the issue to prevent data loss.
              </p>
            </div>

            {this.state.error?.message && (
              <div className="p-3 bg-[#F8F0E5] border border-[#E6D8C7] rounded-xl text-left text-[11px] font-mono text-[#806A56] overflow-x-auto max-h-28">
                {this.state.error.message}
              </div>
            )}

            <div className="flex flex-col sm:flex-row items-center gap-2.5 pt-2">
              <button
                onClick={this.handleReload}
                className="w-full flex items-center justify-center gap-2 px-4 py-3 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] text-xs font-bold rounded-xl transition-all shadow-md cursor-pointer"
              >
                <RefreshCw className="w-4 h-4" />
                Reload Application
              </button>
              <button
                onClick={this.handleResetCache}
                className="w-full flex items-center justify-center gap-2 px-4 py-3 bg-[#F8F0E5] hover:bg-[#EFE3D3] border border-[#E6D8C7] text-[#806A56] hover:text-[#38271C] text-xs font-semibold rounded-xl transition-all cursor-pointer"
              >
                <Trash2 className="w-4 h-4" />
                Clear Cache & Restart
              </button>
            </div>
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}
