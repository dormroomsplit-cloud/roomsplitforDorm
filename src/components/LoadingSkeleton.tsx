import React, { useEffect, useState } from 'react';
import { ButtonSpinner } from './ButtonSpinner';

export function useDelayedLoading(isLoading: boolean, delayMs: number = 180): boolean {
  const [visible, setVisible] = useState<boolean>(false);

  useEffect(() => {
    if (!isLoading) {
      setVisible(false);
      return;
    }

    const timer = window.setTimeout(() => {
      setVisible(true);
    }, delayMs);

    return () => window.clearTimeout(timer);
  }, [isLoading, delayMs]);

  return isLoading && visible;
}

interface LoadingSkeletonProps {
  isLoading: boolean;
  label?: string;
}

export const WelcomeSkeleton: React.FC<LoadingSkeletonProps> = ({
  isLoading,
  label = 'RoomSplit',
}) => {
  const showAnimated = useDelayedLoading(isLoading, 180);

  return (
    <div
      role="status"
      aria-live="polite"
      aria-label={label}
      className="min-h-screen bg-transparent text-on-surface antialiased flex flex-col items-center justify-center p-4 relative z-10"
    >
      <div
        className={`w-full max-w-md flex flex-col items-center text-center transition-opacity duration-200 ${
          showAnimated ? 'opacity-100' : 'opacity-0'
        }`}
      >
        <div className="w-14 h-14 rounded-2xl bg-primary text-white flex items-center justify-center font-bold text-xl tracking-tight shadow-lg shadow-primary/20 mb-3">
          RS
        </div>

        <div className="inline-flex items-center gap-1.5 text-xs font-medium text-outline mb-5">
          <ButtonSpinner className="w-3.5 h-3.5 text-primary" />
          <span>{label}...</span>
        </div>

        <div className="w-full bg-white/95 rounded-3xl p-5 shadow-sm border border-black/[0.06] text-start space-y-4">
          <div className="h-10 rounded-2xl bg-surface-container-low animate-pulse" />
          <div className="space-y-2">
            <div className="h-4 w-32 rounded-lg bg-surface-container animate-pulse" />
            <div className="h-3 w-48 rounded-lg bg-surface-container-low animate-pulse" />
          </div>
          <div className="space-y-3 pt-1">
            <div className="h-10 rounded-xl bg-surface-container-low animate-pulse" />
            <div className="h-10 rounded-xl bg-surface-container-low animate-pulse" />
            <div className="h-11 rounded-xl bg-primary/15 animate-pulse mt-2" />
          </div>
        </div>
      </div>
    </div>
  );
};

export const AppShellSkeleton: React.FC<LoadingSkeletonProps> = ({
  isLoading,
  label = 'RoomSplit',
}) => {
  const showAnimated = useDelayedLoading(isLoading, 180);

  return (
    <div
      role="status"
      aria-live="polite"
      aria-label={label}
      className="min-h-screen bg-transparent text-on-surface antialiased flex flex-col items-center relative z-10"
    >
      <div className="w-full max-w-md min-h-screen flex flex-col bg-white/35 shadow-2xl relative border-x border-outline-variant/25">
        {/* Top Header Skeleton */}
        <div
          className={`fixed top-0 w-full max-w-md z-40 pt-safe bg-surface/90 backdrop-blur-xl border-b border-black/[0.04] transition-opacity duration-200 ${
            showAnimated ? 'opacity-100' : 'opacity-0'
          }`}
        >
          <div className="h-11.5 px-3 flex items-center justify-between">
            <div className="flex items-center gap-2">
              <div className="w-7 h-7 rounded-lg bg-surface-container animate-pulse" />
              <div className="space-y-1">
                <div className="h-2 w-16 rounded bg-primary/20 animate-pulse" />
                <div className="h-3 w-20 rounded bg-surface-container animate-pulse" />
              </div>
            </div>
            <div className="flex items-center gap-1.5">
              <div className="h-6.5 w-12 rounded-full bg-surface-container animate-pulse" />
              <div className="h-6.5 w-20 rounded-full bg-surface-container animate-pulse" />
              <div className="w-6.5 h-6.5 rounded-full bg-surface-container animate-pulse" />
            </div>
          </div>
        </div>

        {/* Main Content Skeleton */}
        <main
          className={`flex-1 flex flex-col w-full px-4 pt-15 pb-24 gap-3 transition-opacity duration-200 ${
            showAnimated ? 'opacity-100' : 'opacity-0'
          }`}
        >
          {/* Room Header Info Card */}
          <div className="bg-white/95 rounded-2xl p-3 shadow-xs border border-black/[0.04] flex items-center justify-between">
            <div className="flex items-center gap-2.5">
              <div className="w-8 h-8 rounded-xl bg-primary/20 animate-pulse shrink-0" />
              <div className="space-y-1.5">
                <div className="h-3.5 w-28 rounded-md bg-surface-container animate-pulse" />
                <div className="h-2.5 w-20 rounded-md bg-surface-container-low animate-pulse" />
              </div>
            </div>
            <div className="inline-flex items-center gap-1.5 text-[11px] font-medium text-outline">
              <ButtonSpinner className="w-3.5 h-3.5 text-primary" />
              <span>{label}...</span>
            </div>
          </div>

          {/* Group Financial Summary Card */}
          <div className="bg-white/95 rounded-2xl p-4 shadow-sm border border-black/[0.05] flex flex-col gap-3">
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <div className="h-2.5 w-28 rounded bg-surface-container animate-pulse" />
                <div className="h-4 w-16 rounded-full bg-emerald-50 animate-pulse" />
              </div>
              <div className="h-8 w-40 rounded-lg bg-surface-container animate-pulse mt-1" />
              <div className="h-2.5 w-36 rounded bg-surface-container-low animate-pulse" />
            </div>

            <div className="grid grid-cols-2 gap-2 pt-2 border-t border-black/[0.04]">
              <div className="p-2.5 rounded-xl bg-surface-container-low/70 space-y-1.5">
                <div className="h-2.5 w-16 rounded bg-surface-container animate-pulse" />
                <div className="h-4 w-24 rounded bg-surface-container animate-pulse" />
              </div>
              <div className="p-2.5 rounded-xl bg-surface-container-low/70 space-y-1.5">
                <div className="h-2.5 w-16 rounded bg-surface-container animate-pulse" />
                <div className="h-4 w-24 rounded bg-surface-container animate-pulse" />
              </div>
            </div>

            <div className="h-10 w-full rounded-xl bg-primary/15 animate-pulse" />
          </div>

          {/* Recent Purchases Card */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between px-1">
              <div className="h-3 w-28 rounded bg-surface-container animate-pulse" />
              <div className="h-3 w-16 rounded bg-surface-container-low animate-pulse" />
            </div>
            <div className="bg-white/95 rounded-2xl shadow-xs border border-black/[0.04] divide-y divide-black/[0.03] overflow-hidden">
              {[0, 1, 2].map((idx) => (
                <div key={idx} className="p-3 flex items-center justify-between gap-3">
                  <div className="flex items-center gap-2.5 min-w-0">
                    <div className="w-8 h-8 rounded-xl bg-surface-container-low animate-pulse shrink-0" />
                    <div className="space-y-1.5">
                      <div className="h-3 w-28 rounded bg-surface-container animate-pulse" />
                      <div className="h-2.5 w-20 rounded bg-surface-container-low animate-pulse" />
                    </div>
                  </div>
                  <div className="h-3.5 w-16 rounded bg-surface-container animate-pulse shrink-0" />
                </div>
              ))}
            </div>
          </div>
        </main>

        {/* Bottom Dock Navigation Skeleton */}
        <div
          className={`fixed bottom-0 w-full max-w-md z-40 pb-safe bg-surface/92 backdrop-blur-xl border-t border-black/[0.04] transition-opacity duration-200 ${
            showAnimated ? 'opacity-100' : 'opacity-0'
          }`}
        >
          <div className="h-12 px-3 flex items-center justify-between">
            <div className="w-8 h-6 rounded-lg bg-surface-container-low animate-pulse" />
            <div className="w-8 h-6 rounded-lg bg-surface-container-low animate-pulse" />
            <div className="w-9.5 h-9.5 -mt-3 rounded-full bg-primary/25 animate-pulse" />
            <div className="w-8 h-6 rounded-lg bg-surface-container-low animate-pulse" />
            <div className="w-8 h-6 rounded-lg bg-surface-container-low animate-pulse" />
          </div>
        </div>
      </div>
    </div>
  );
};

export const GroupsListSkeleton: React.FC<{ isLoading: boolean }> = ({ isLoading }) => {
  const showAnimated = useDelayedLoading(isLoading, 180);

  return (
    <div
      role="status"
      aria-live="polite"
      className={`space-y-2 transition-opacity duration-200 ${
        showAnimated ? 'opacity-100' : 'opacity-0'
      }`}
    >
      {[0, 1].map((idx) => (
        <div
          key={idx}
          className="w-full p-3 rounded-xl bg-white/95 border border-black/[0.05] flex items-center justify-between"
        >
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-8 h-8 rounded-lg bg-surface-container animate-pulse shrink-0" />
            <div className="space-y-1.5">
              <div className="h-3 w-28 rounded bg-surface-container animate-pulse" />
              <div className="h-2.5 w-36 rounded bg-surface-container-low animate-pulse" />
            </div>
          </div>
          <div className="h-3 w-12 rounded bg-surface-container-low animate-pulse shrink-0" />
        </div>
      ))}
    </div>
  );
};
