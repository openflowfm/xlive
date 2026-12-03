// The browser console, as the stories' desktop app shows it: the same Web Audio mix, but
// saying it's the app's (so the insert picker lists the Mac's plug-ins). Plug-ins picked here
// pass through, as they do in the browser; only the real app hosts them.
import { Console as WebConsole } from '../audio/console';
import { isApp } from './backend';

export * from '../audio/console';

export class Console extends WebConsole {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  constructor(...args: ConstructorParameters<typeof WebConsole>) { super(...args); (this as any).native = isApp; }
}
