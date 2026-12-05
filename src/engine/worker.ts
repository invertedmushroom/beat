import { arenaClassicModule } from '../games/arenaClassic';
import { installGameWorker } from './gameWorker';

installGameWorker(self, [arenaClassicModule]);
