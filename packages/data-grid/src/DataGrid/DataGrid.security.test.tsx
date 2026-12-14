import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DataGrid, useGridApiRef } from './DataGrid';
import type { DataGridProps, GridApi, GridColDef, GridDataSource, GridDataSourceGetRowsResult } from './DataGrid.types';
import { GridDataSourceCacheDefault } from './features/dataSourceCache';
import { buildCsv } from './features/export';

type Item = { id: number; name: string };

const columns: GridColDef<Item>[] = [{ field: 'name', headerName: 'Name', editable: true }];

describe('CSV formula escaping', () => {
  const cell = (value: unknown, column: Partial<GridColDef> = {}) =>
    buildCsv([{ id: 1, v: value }], [{ field: 'v', ...column }], { includeHeaders: false, escapeFormulas: true });

  it('escapes by the exported text, whatever the value is', () => {
    expect(cell('=1+1')).toBe("'=1+1");
    expect(cell('=1+1', { type: 'number' })).toBe("'=1+1");
    expect(cell(['=1+1'])).toBe("'=1+1");
    expect(cell({ name: '@SUM(A1)' }, { valueFormatter: (value: any) => value.name })).toBe("'@SUM(A1)");
    expect(cell(7, { type: 'number', valueFormatter: () => '=1+1' })).toBe("'=1+1");
    expect(cell(7, { type: 'number', valueFormatter: () => "+cmd|' /C calc'!A0" })).toBe("'+cmd|' /C calc'!A0");
  });

  it('escapes headers', () => {
    const header = [{ field: 'v', headerName: '=1+1' }];
    expect(buildCsv([], header, { escapeFormulas: true })).toBe("'=1+1");
    expect(buildCsv([], header)).toBe('=1+1');
  });

  it('leaves numbers alone', () => {
    expect(cell(-3)).toBe('-3');
    expect(cell(-1e-7, { type: 'number' })).toBe('-1e-7');
    expect(cell('-12.50', { type: 'number' })).toBe('-12.50');
    expect(cell(-3, { type: 'number', valueFormatter: (value: any) => `${value} km/h` })).toBe('-3 km/h');
  });
});

describe('row ids named like object internals', () => {
  const rows = [
    { id: '__proto__', name: 'Eve' },
    { id: 'b', name: 'Bob' },
  ];
  const gridCell = (text: string) => screen.getByText(text).closest('[role="gridcell"]') as HTMLElement;

  afterEach(() => {
    delete (Object.prototype as any).name;
  });

  it('selects their cells without changing Object.prototype', () => {
    let api: { current: GridApi } | undefined;
    function Harness() {
      const apiRef = useGridApiRef();
      api = apiRef;
      return <DataGrid rows={rows} columns={[{ field: 'name' }]} cellSelection apiRef={apiRef} disableVirtualization />;
    }
    render(<Harness />);

    fireEvent.mouseDown(gridCell('Eve'), { button: 0 });
    expect(({} as any).name).toBeUndefined();
    expect(gridCell('Eve').getAttribute('aria-selected')).toBe('true');
    expect(gridCell('Bob').getAttribute('aria-selected')).toBe('false');

    fireEvent.mouseDown(gridCell('Bob'), { button: 0, ctrlKey: true });
    expect(gridCell('Eve').getAttribute('aria-selected')).toBe('true');
    expect(gridCell('Bob').getAttribute('aria-selected')).toBe('true');

    act(() => api?.current.selectCellRange({ id: '__proto__', field: 'name' }, { id: 'b', field: 'name' }));
    expect(({} as any).name).toBeUndefined();
    expect(gridCell('Eve').getAttribute('aria-selected')).toBe('true');
  });
});

describe('switching dataSource', () => {
  const respond = (name: string): GridDataSourceGetRowsResult<Item> => ({ rows: [{ id: 1, name }], rowCount: 1 });
  const makeSource = (name: string) => ({ getRows: vi.fn(async () => respond(name)) });
  const grid = (dataSource: GridDataSource<Item>, props: Partial<DataGridProps<Item>> = {}) => (
    <DataGrid rows={[]} columns={columns} dataSource={dataSource} disableVirtualization {...props} />
  );

  it.each([
    ['pages', {}],
    ['lazy loading', { lazyLoading: true, lazyLoadingRequestThrottleMs: 0 }],
    ['a cache of its own', { dataSourceCache: new GridDataSourceCacheDefault() }],
  ])('drops the old rows at once and loads the new ones, with %s', async (_name, props) => {
    const [a, b] = [makeSource('Row of A'), makeSource('Row of B')];
    const { rerender } = render(grid(a, props));
    await screen.findByText('Row of A');

    rerender(grid(b, props));
    expect(screen.queryByText('Row of A')).toBeNull();
    await screen.findByText('Row of B');
    expect(b.getRows).toHaveBeenCalled();
  });

  it('ignores and does not cache an answer of the old source that arrives late', async () => {
    let answer: ((response: GridDataSourceGetRowsResult<Item>) => void) | undefined;
    const slow = { getRows: vi.fn(() => new Promise<GridDataSourceGetRowsResult<Item>>((resolve) => (answer = resolve))) };
    const b = makeSource('Row of B');
    const dataSourceCache = new GridDataSourceCacheDefault();
    const set = vi.spyOn(dataSourceCache, 'set');
    const { rerender } = render(grid(slow, { dataSourceCache }));
    await waitFor(() => expect(answer).toBeDefined());

    rerender(grid(b, { dataSourceCache }));
    await screen.findByText('Row of B');
    await act(async () => answer?.(respond('Row of A')));

    expect(screen.queryByText('Row of A')).toBeNull();
    expect(set.mock.calls.map(([, response]) => response.rows[0].name)).toEqual(['Row of B']);
  });

  it('closes an open editor, so its value is not saved to the new source', async () => {
    const [a, b] = [makeSource('Row of A'), { ...makeSource('Row of B'), updateRow: vi.fn() }];
    const { rerender } = render(grid(a));
    fireEvent.doubleClick(await screen.findByText('Row of A'));
    fireEvent.change(screen.getByRole('textbox', { name: 'Name' }), { target: { value: 'Draft of A' } });

    rerender(grid(b));
    await screen.findByText('Row of B');
    expect(screen.queryByDisplayValue('Draft of A')).toBeNull();
    expect(b.updateRow).not.toHaveBeenCalled();
  });

  it('does not put a save to the old source into the new rows', async () => {
    let save: ((row: Item) => void) | undefined;
    const a = { ...makeSource('Row of A'), updateRow: vi.fn(() => new Promise<Item>((resolve) => (save = resolve))) };
    const { rerender } = render(grid(a));
    fireEvent.doubleClick(await screen.findByText('Row of A'));
    const input = screen.getByRole('textbox', { name: 'Name' });
    fireEvent.change(input, { target: { value: 'Saved to A' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(save).toBeDefined());

    rerender(grid(makeSource('Row of B')));
    await screen.findByText('Row of B');
    await act(async () => save?.({ id: 1, name: 'Saved to A' }));
    expect(screen.queryByText('Saved to A')).toBeNull();
    expect(screen.getByText('Row of B')).toBeTruthy();
  });

  it('keeps the rows when the same source renders again', async () => {
    const a = makeSource('Row of A');
    const { rerender } = render(grid(a));
    await screen.findByText('Row of A');
    rerender(grid(a));
    expect(screen.getByText('Row of A')).toBeTruthy();
    expect(a.getRows).toHaveBeenCalledTimes(1);
  });
});
