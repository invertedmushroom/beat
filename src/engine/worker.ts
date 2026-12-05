import { arenaClassicModule } from '../games/arenaClassic';
import { platformerModule } from '../games/platformer';
import { installGameWorker } from './gameWorker';

installGameWorker(self, [arenaClassicModule, platformerModule]);
