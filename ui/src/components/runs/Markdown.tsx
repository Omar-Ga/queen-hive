import React from 'react';

// Light Markdown for worker reports and transcripts: headings, lists, code blocks, and inline
// code / bold / italic. Text is rendered as text, never as HTML.
const inlineMarkdown = (text: string, keyPrefix: string) => text.split(/(`[^`]+`|\*\*[^*]+\*\*|\*[^*]+\*)/g).map((part, index) => {
  const key = `${keyPrefix}-${index}`;
  if (part.startsWith('`') && part.endsWith('`')) return <code key={key}>{part.slice(1, -1)}</code>;
  if (part.startsWith('**') && part.endsWith('**')) return <strong key={key}>{part.slice(2, -2)}</strong>;
  if (part.startsWith('*') && part.endsWith('*')) return <em key={key}>{part.slice(1, -1)}</em>;
  return <React.Fragment key={key}>{part}</React.Fragment>;
});

export const TranscriptMarkdown: React.FC<{ content: string }> = ({ content }) => {
  const blocks: React.ReactNode[] = [];
  let paragraph: string[] = [];
  let list: string[] = [];
  let code: string[] | null = null;
  const flushParagraph = () => {
    if (paragraph.length) blocks.push(<p key={`p-${blocks.length}`}>{inlineMarkdown(paragraph.join(' '), `p-${blocks.length}`)}</p>);
    paragraph = [];
  };
  const flushList = () => {
    if (list.length) blocks.push(<ul key={`ul-${blocks.length}`}>{list.map((item, index) => <li key={index}>{inlineMarkdown(item, `li-${blocks.length}-${index}`)}</li>)}</ul>);
    list = [];
  };
  for (const line of String(content || '').split(/\r?\n/)) {
    if (line.trim().startsWith('```')) {
      flushParagraph(); flushList();
      if (code) { blocks.push(<pre key={`code-${blocks.length}`}><code>{code.join('\n')}</code></pre>); code = null; }
      else code = [];
    } else if (code) code.push(line);
    else if (!line.trim()) { flushParagraph(); flushList(); }
    else {
      const heading = /^(#{1,3})\s+(.+)$/.exec(line);
      const item = /^\s*(?:[-*+]\s+|\d+[.)]\s+)(.+)$/.exec(line);
      if (heading) {
        flushParagraph(); flushList();
        const title = inlineMarkdown(heading[2], `h-${blocks.length}`);
        const key = `h-${blocks.length}`;
        if (heading[1].length === 1) blocks.push(<h3 key={key}>{title}</h3>);
        else if (heading[1].length === 2) blocks.push(<h4 key={key}>{title}</h4>);
        else blocks.push(<h5 key={key}>{title}</h5>);
      } else if (item) { flushParagraph(); list.push(item[1]); }
      else { flushList(); paragraph.push(line.trim()); }
    }
  }
  if (code) blocks.push(<pre key={`code-${blocks.length}`}><code>{code.join('\n')}</code></pre>);
  flushParagraph(); flushList();
  return <div className="transcript-markdown">{blocks}</div>;
};
