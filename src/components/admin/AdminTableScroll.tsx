import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ArrowLeft, ArrowRight } from 'lucide-react';

export function AdminTableScroll({ label, children, className = '' }: {
  label: string;
  children: ReactNode;
  className?: string;
}) {
  const viewport = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState({ left: false, right: false });

  useEffect(() => {
    const el = viewport.current!;
    const update = () => {
      const left = el.scrollLeft > 1;
      const right = el.scrollWidth - el.clientWidth - el.scrollLeft > 1;
      setEdges(prev => prev.left === left && prev.right === right ? prev : { left, right });
    };
    const observer = new ResizeObserver(update);
    observer.observe(el);
    if (el.firstElementChild) observer.observe(el.firstElementChild);
    el.addEventListener('scroll', update, { passive: true });
    update();
    return () => {
      el.removeEventListener('scroll', update);
      observer.disconnect();
    };
  }, [label]);

  function move(direction: number) {
    const el = viewport.current!;
    el.scrollBy({ left: direction * el.clientWidth * 0.8 });
  }

  return (
    <div className={'min-w-0 overflow-hidden ' + className}>
      {(edges.left || edges.right) && (
        <div className="flex items-center gap-2 px-3 py-1 border-b border-[#E6D8C7] text-[#493222] bg-[#FFF9F1]">
          <span className="text-xs font-semibold mr-auto">Scroll sideways for more</span>
          <button aria-label="Previous columns" disabled={!edges.left} onClick={() => move(-1)}
            className="grid place-items-center size-10 rounded-xl bg-[#F8F0E5] disabled:opacity-35 cursor-pointer"><ArrowLeft size={16}/></button>
          <button aria-label="Next columns" disabled={!edges.right} onClick={() => move(1)}
            className="grid place-items-center size-10 rounded-xl bg-[#F8F0E5] disabled:opacity-35 cursor-pointer"><ArrowRight size={16}/></button>
        </div>
      )}
      <div ref={viewport} role="region" aria-label={label} tabIndex={0}
        className="admin-table overflow-x-auto overscroll-x-contain focus-visible:outline-offset-[-2px]">
        {children}
      </div>
    </div>
  );
}
