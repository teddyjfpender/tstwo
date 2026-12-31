import { serveLane } from './lanes';
type LaneEvent = MessageEvent<Parameters<typeof serveLane>[0]>;
declare const self: { onmessage: (event: LaneEvent) => void };
self.onmessage = (event) => serveLane(event.data);
