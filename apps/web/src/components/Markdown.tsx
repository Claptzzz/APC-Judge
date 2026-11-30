import 'katex/dist/katex.min.css';
import ReactMarkdown from 'react-markdown';
import rehypeKatex from 'rehype-katex';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';

/**
 * Enunciados, ejemplos, vista previa del formulario de problemas y respuestas del asistente.
 * `skipHtml` descarta el HTML crudo del Markdown (react-markdown no usa
 * `dangerouslySetInnerHTML` y no hay `rehype-raw`); los links externos abren en otra pestaña.
 * La matemática va en `$...$` (en línea) y `$$...$$` (en bloque) y la renderiza KaTeX como
 * nodos de hast, no como HTML crudo. Este componente solo lo importan páginas con carga
 * diferida, así que KaTeX, su CSS y sus fuentes quedan fuera del bundle inicial.
 *
 * `throwOnError: false`: rehype-katex no acepta esa opción (la quita de su tipo `Options`)
 * porque la gestiona él: renderiza con `throwOnError: true` y, si KaTeX lanza, vuelve a
 * renderizar con `throwOnError: false`. Una fórmula mal escrita queda marcada como
 * `.katex-error` (estilo en `index.css`) y el resto del enunciado se muestra igual.
 */
export function Markdown({ children, className }: { children: string; className?: string }) {
  return (
    <div className={className ?? 'prose-juez'}>
      <ReactMarkdown
        remarkPlugins={[remarkGfm, remarkMath]}
        rehypePlugins={[rehypeKatex]}
        skipHtml
        components={{
          a: ({ href, children: linkChildren }) => (
            <a href={href} target="_blank" rel="noreferrer noopener">
              {linkChildren}
            </a>
          ),
        }}
      >
        {children}
      </ReactMarkdown>
    </div>
  );
}
