import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import ToolCallsSummary from './ToolCallsSummary';

const calls = [{ name: 'tavily_search', calls: 2, errors: 0 }];

/** The class list of the <small> Box that wraps the adherence line. */
function adherenceBoxClass(html: string, text: string): string {
  const match = html.match(new RegExp(`<small class="([^"]*)">(?:(?!</small>).)*${text}`));
  return match?.[1] ?? '';
}

// Cloudscape's small Box is inline unless display="block"; the live check
// (R-6) found "tavily_search 2Within its tools list" run together.
describe('ToolCallsSummary', () => {
  it('puts "Within its tools list" on its own line under the counts', () => {
    const html = renderToStaticMarkup(
      <ToolCallsSummary toolCalls={calls} toolsList={['tavily_search']} />,
    );
    expect(html).toContain('tavily_search 2');
    expect(adherenceBoxClass(html, 'Within its tools list')).toMatch(/d-block/);
  });

  it('puts the outside-list warning on its own line under the counts', () => {
    const html = renderToStaticMarkup(
      <ToolCallsSummary toolCalls={calls} toolsList={['browser']} />,
    );
    expect(html).toContain('Outside its tools list: tavily_search');
    expect(adherenceBoxClass(html, 'Outside its tools list')).toMatch(/d-block/);
  });

  it('shows only the counts without a tools list', () => {
    const html = renderToStaticMarkup(<ToolCallsSummary toolCalls={calls} toolsList={undefined} />);
    expect(html).toContain('tavily_search 2');
    expect(html).not.toContain('tools list');
  });
});
