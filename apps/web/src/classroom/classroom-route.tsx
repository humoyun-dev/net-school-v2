import { useParams } from 'react-router';
import { RoomPage } from './room-page.tsx';

export function ClassroomRoute() {
  const { roomId } = useParams();
  return <RoomPage key={roomId} />;
}
