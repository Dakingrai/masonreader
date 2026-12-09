import { PaperReaderElement } from './element.js';

export { PaperReaderElement };
export { ServerStore, StaticStore, askStream } from './api.js';

if (!customElements.get('paper-reader')) customElements.define('paper-reader', PaperReaderElement);

declare global {
  interface HTMLElementTagNameMap {
    'paper-reader': PaperReaderElement;
  }
}
