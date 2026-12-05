import './styles.css';
import { createRoomDirectory } from './rooms/directoryFactory';
import { BeatApp } from './app';

const root = document.querySelector<HTMLDivElement>('#app');

if (!root) {
  throw new Error('missing #app root');
}

const app = new BeatApp(root, await createRoomDirectory());
app.start();

if (import.meta.hot) {
  import.meta.hot.dispose(() => app.destroy());
}

