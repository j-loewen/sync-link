import { useEffect, useRef, type ReactNode } from 'react';
import { Box, Card, Stack, type BoxProps, type StackProps } from '@mantine/core';
import classes from './Fill.module.css';

const cx = (...names: (string | undefined)[]) => names.filter(Boolean).join(' ');

/*
 * Pages that use the window's height: <FillPage> holds what stays in view and one part that takes
 * the rest, with a <Scroll> for what is long. Parts between the page and the scroller pass the
 * height on: <Fill> takes all of it, `classes.fit` only what its content needs. On narrow or low
 * windows all of this is ordinary flow and the page scrolls.
 */

/** A page as high as the window. */
export function FillPage({ className, ...props }: StackProps & { children: ReactNode }) {
  return <Stack className={cx(classes.page, className)} {...props} />;
}

/** A part that takes the height left. */
export function Fill({ className, ...props }: StackProps & { children: ReactNode }) {
  return <Stack className={cx(classes.fill, className)} {...props} />;
}

/** Scrolls by itself, in both directions: put a table in with `stickyHeader` and `miw`. */
export function Scroll({ className, ...props }: BoxProps & { children: ReactNode }) {
  return <Box className={cx(classes.scroll, className)} {...props} />;
}

/** A card around a long table: as high as its rows, at most down to the bottom of the window. */
export function TableCard({ children }: { children: ReactNode }) {
  return (
    <Card withBorder className={classes.fit}>
      {children}
    </Card>
  );
}

/** A list and the details of its selected item side by side, both down to the bottom of the window. */
export function SplitPanels({ list, children }: { list: ReactNode; children: ReactNode }) {
  return (
    <div className={classes.split}>
      {list}
      {children}
    </div>
  );
}

/**
 * The list of <SplitPanels>: `header` stays above the scrolling items. `selected` names the
 * selected item (its element has `data-active`): it is scrolled into view when it changes.
 */
export function ListPanel({ header, selected, children }: { header: ReactNode; selected: string | undefined; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const box = ref.current;
    const item = box?.querySelector<HTMLElement>('[data-active]');
    if (!box || !item) return;
    // Only the list moves (scrollIntoView could move the page too).
    const list = box.getBoundingClientRect();
    const row = item.getBoundingClientRect();
    if (row.top < list.top) box.scrollTop -= list.top - row.top;
    else if (row.bottom > list.bottom) box.scrollTop += row.bottom - list.bottom;
  }, [selected]);
  return (
    <Card withBorder p="xs" className={classes.fill}>
      <Box mb="xs">{header}</Box>
      <div ref={ref} className={cx(classes.scroll, classes.list)}>
        {children}
      </div>
    </Card>
  );
}

export { classes as fillClasses };
