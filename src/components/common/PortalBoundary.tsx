import React from 'react';
import { isChunkOrDynamicImportError, recoverFromChunkLoadError } from '../../lib/pwaUpdateManager';
import { AwkumEmblem } from './AwkumLogo';

export class PortalChunkErrorBoundary extends React.Component<
  { children: React.ReactNode },
  { hasError: boolean; isChunkError: boolean }
> {
  constructor(props: { children: React.ReactNode }) {
    super(props);
    this.state = { hasError: false, isChunkError: false };
  }

  static getDerivedStateFromError(error: unknown): { hasError: boolean; isChunkError: boolean } {
    return {
      hasError: true,
      isChunkError: isChunkOrDynamicImportError(error),
    };
  }

  componentDidCatch(error: unknown): void {
    if (isChunkOrDynamicImportError(error)) {
      void recoverFromChunkLoadError({ versionToken: 'portal-chunk-recovery' });
    }
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="min-h-screen bg-[#F8F0E5] flex flex-col items-center justify-center p-6 text-center">
          <div className="max-w-sm w-full bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl p-6 shadow-md space-y-3">
            <h2 className="text-base font-bold text-[#38271C]">
              {this.state.isChunkError ? 'App Update Required' : 'Unable to load workspace'}
            </h2>
            <p className="text-xs text-[#806A56]">
              {this.state.isChunkError
                ? 'A newer version of AWKUM ClassHub was published. Reload to fetch the updated module.'
                : 'Reload the workspace to start a fresh copy of the app.'}
            </p>
            <button
              type="button"
              onClick={() => {
                if (this.state.isChunkError) {
                  void recoverFromChunkLoadError({ versionToken: 'portal-chunk-recovery-manual' }).then(
                    (reloaded) => {
                      if (!reloaded) {
                        this.setState({ hasError: false, isChunkError: false });
                      }
                    }
                  );
                } else {
                  // Remounting the same modules cannot recover a stale React runtime.
                  window.location.reload();
                }
              }}
              className="w-full py-2.5 px-4 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] text-xs font-bold rounded-xl transition-colors cursor-pointer"
            >
              {this.state.isChunkError ? 'Reload Updated App' : 'Reload Workspace'}
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

export const ModalLoadingFallback = ({ label }: { label: string }) => (
  <div role="status" className="fixed inset-0 z-50 grid place-items-center bg-black/30">
    <span className="rounded-xl bg-[#FFF9F1] p-4 text-sm text-[#493222]">{label}</span>
  </div>
);

export const PortalLoadingFallback: React.FC<{ label?: string }> = ({ label = 'Loading workspace...' }) => (
  <div className="min-h-screen bg-[#F8F0E5] flex flex-col items-center justify-center p-6 text-center">
    <div className="w-12 h-12 rounded-2xl bg-[#FFFDF9] border border-[#E6D8C7] flex items-center justify-center mb-3 shadow-sm">
      <AwkumEmblem size={28} />
    </div>
    <p className="text-sm font-semibold text-[#493222]">{label}</p>
    <p className="text-xs text-[#806A56] mt-1">AWKUM ClassHub</p>
  </div>
);
