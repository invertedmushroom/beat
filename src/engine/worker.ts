import { arenaClassicModule } from '../games/arenaClassic';
import { platformerModule, singleCrossingModule } from '../games/platformer';
import { installGameWorker } from './gameWorker';

installGameWorker(self, [arenaClassicModule, platformerModule, singleCrossingModule]);
