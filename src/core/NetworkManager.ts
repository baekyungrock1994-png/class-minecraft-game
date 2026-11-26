import { initializeApp, FirebaseApp } from 'firebase/app';
import {
  getAuth,
  signInAnonymously,
  Auth,
  User
} from 'firebase/auth';
import {
  getDatabase,
  ref,
  set,
  get,
  update,
  remove,
  push,
  onValue,
  onChildAdded,
  onChildChanged,
  onChildRemoved,
  onDisconnect,
  runTransaction,
  Database,
  DataSnapshot
} from 'firebase/database';
import * as THREE from 'three';
import { BlockType, WorldType, PlotInfo } from './Constants.ts';

/**
 * [보안] 마을 관리 PIN 을 평문 대신 해시로 저장/비교하기 위한 도우미.
 * 방 코드와 PIN 을 합쳐 해시하므로, 다른 방의 해시를 재사용할 수 없습니다.
 * (crypto.subtle 은 HTTPS/localhost 에서만 동작하며, 없으면 빈 문자열을 돌려줍니다.)
 */
export async function hashRoomPin(roomCode: string, pin: string): Promise<string> {
  const cleanPin = (pin || '').trim();
  if (!cleanPin) return '';
  if (typeof crypto === 'undefined' || !crypto.subtle) return '';
  const data = new TextEncoder().encode(`${roomCode}:${cleanPin}`);
  const digest = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

export interface PlayerNetworkData {
  uid: string;
  name: string;
  role: 'teacher' | 'student';
  plotId: number;
  x: number;
  y: number;
  z: number;
  rotY: number;
  currentWorld: WorldType;
  isFlying: boolean;
  isCrouching?: boolean;
  lastActive: number;
}

/**
 * 자원 구역에 새로 심어진 나무 (원래 생성된 50그루와 별개로, 심은 사람 외 다른 모든 플레이어의
 * 화면에도 "살아있는 나무"로 집계되도록 전파한다)
 */
export interface ResourceTreeDelta {
  rootX: number;
  rootY: number;
  rootZ: number;
  trunkKeys: string[];
  leafKeys: string[];
}

export interface BlockDeltaData {
  worldType: WorldType;
  x: number;
  y: number;
  z: number;
  blockType: BlockType;
  placedBy: string;
}

export interface ChatMessage {
  id: string;
  senderUid: string;
  senderName: string;
  role: 'teacher' | 'student';
  message: string;
  timestamp: number;
}

export interface JoinRequestData {
  uid: string;
  name: string;
  requestedAt: number;
  status: 'pending' | 'approved' | 'rejected';
  plotId?: number;
}

/**
 * 2칸 높이 문(DOOR)의 열림/닫힘 상태 및 소유자/비밀번호 정보
 * (비밀번호는 평문 저장 — 실제 보안이 아니라 친구끼리 가볍게 잠그는 용도의 캐주얼 기능)
 */
export interface DoorData {
  worldType: WorldType;
  x: number;
  y: number;
  z: number;
  isOpen: boolean;
  ownerUid: string;
  ownerName: string;
  password: string | null;
}

/**
 * 캐릭터를 직접 클릭해서 보내는 1:1 거래/카드 투기장 신청
 * (받는 사람의 uid를 키로 사용, 한 번에 한 건만 유지)
 */
export interface InviteData {
  type: 'trade' | 'arena';
  roomId: number;
  fromUid: string;
  fromName: string;
  toUid: string;
  toName: string;
  timestamp: number;
  status: 'pending' | 'accepted' | 'declined';
}

/**
 * 반 전체가 함께하는 "숲 살리기" 공동 미션 상태 (홍수 중에만 active)
 * 누가 나무를 심든 planted가 1씩 올라가고, 모든 플레이어 화면의 수위가 함께 내려간다.
 */
export interface RestorationContributor {
  name: string;
  count: number;
}

export interface RestorationState {
  active: boolean;
  kind: 'deforestation' | 'disaster';
  startLevel: number;
  planted: number;
  required: number;
  contributors?: Record<string, RestorationContributor>;
  lastPlanterUid?: string;
  lastPlanterName?: string;
  startedAt: number;
  completedAt?: number;
  cancelledAt?: number;
}

/** 나무 1그루당 내려가는 수위 (블록) */
export const RESTORATION_WATER_DROP = 0.4;
/** 평지 지면 높이: 수위가 여기까지 내려가면 홍수 종료 */
export const RESTORATION_GROUND_LEVEL = 4.0;

export function getRestorationWaterLevel(state: RestorationState): number {
  const level = state.startLevel - (state.planted || 0) * RESTORATION_WATER_DROP;
  return Math.max(RESTORATION_GROUND_LEVEL, Math.round(level * 10) / 10);
}

export class NetworkManager {
  private app: FirebaseApp;
  private auth: Auth;
  private db: Database;

  public currentUser: User | null = null;
  public roomCode: string = '';
  public role: 'teacher' | 'student' = 'student';
  public playerName: string = '';
  public myPlotId: number = 1;
  public isHost: boolean = false;

  // 원격 플레이어 관리
  private remotePlayers: Map<string, {
    data: PlayerNetworkData;
    mesh: THREE.Group;
    targetPos: THREE.Vector3;
    targetRotY: number;
    speechBubble?: THREE.Sprite;
    bubbleTimeout?: any;
  }> = new Map();

  private scene: THREE.Scene;
  private lastSendTime: number = 0;
  private sendIntervalMs: number = 100; // 초당 10회 위치 전송

  // 콜백들
  public onBlockUpdate?: (delta: BlockDeltaData) => void;
  public onRoomReset?: () => void;
  public onPlotReset?: (plotId: number) => void;
  public onPlayerListUpdate?: (players: PlayerNetworkData[]) => void;
  public onChatMessage?: (chat: ChatMessage) => void;
  public onMyNameChanged?: (newName: string) => void;
  public onMyPlotChanged?: (newPlotId: number) => void;
  public onDisasterChange?: (isActive: boolean) => void;
  public onWaterLevelChange?: (level: number, override: boolean) => void;
  public onRestorationChange?: (state: RestorationState | null) => void;
  public onPendingRequestsUpdate?: (requests: JoinRequestData[]) => void;
  public onJoinApproved?: (plotId: number) => void;
  public onJoinRejected?: () => void;
  public onKicked?: () => void;
  public joinTimestamp: number = Date.now();

  // 자원 구역에 새로 심어진 나무 실시간 동기화
  public onResourceTreePlanted?: (tree: ResourceTreeDelta) => void;

  // 문(DOOR) 열림/닫힘·소유자·비밀번호 실시간 동기화
  public onDoorChange?: (door: DoorData) => void;
  public onDoorRemoved?: (worldType: WorldType, x: number, y: number, z: number) => void;

  // 캐릭터 클릭 1:1 신청 (거래/카드 투기장)
  public onIncomingInvite?: (invite: InviteData) => void;
  public onInviteResponse?: (invite: InviteData) => void;
  private inviteResponseUnsubscribe?: () => void;

  constructor(scene: THREE.Scene) {
    this.scene = scene;

    const env = (import.meta as any).env || {};
    const firebaseConfig = {
      apiKey: env.VITE_FIREBASE_API_KEY || "AIzaSyD7ZY_zQgtX8kzGrfMj5Cp4XuKY05LSSHY",
      authDomain: env.VITE_FIREBASE_AUTH_DOMAIN || "class-minecraft-game.firebaseapp.com",
      projectId: env.VITE_FIREBASE_PROJECT_ID || "class-minecraft-game",
      storageBucket: env.VITE_FIREBASE_STORAGE_BUCKET || "class-minecraft-game.firebasestorage.app",
      messagingSenderId: env.VITE_FIREBASE_MESSAGING_SENDER_ID || "469718606463",
      appId: env.VITE_FIREBASE_APP_ID || "1:469718606463:web:dd2ef1351fb3357eded54a",
      databaseURL: env.VITE_FIREBASE_DATABASE_URL || "https://class-minecraft-game-default-rtdb.firebaseio.com"
    };

    this.app = initializeApp(firebaseConfig);
    this.auth = getAuth(this.app);
    this.db = getDatabase(this.app);
  }

  /**
   * 익명 로그인 수행
   */
  public async loginAnonymously(): Promise<User> {
    if (this.currentUser) return this.currentUser;
    const cred = await signInAnonymously(this.auth);
    this.currentUser = cred.user;
    return cred.user;
  }

  public getDb(): Database {
    return this.db;
  }

  public getRemotePlayer(uid: string) {
    return this.remotePlayers.get(uid) || null;
  }

  public getRemotePlayersList(): PlayerNetworkData[] {
    const list: PlayerNetworkData[] = [];
    for (const [, remote] of this.remotePlayers.entries()) {
      list.push(remote.data);
    }
    return list;
  }

  /**
   * 캐릭터 클릭 감지(레이캐스팅)용: 현재 접속 중인 원격 플레이어들의 3D 아바타와 이름/uid 목록
   */
  public getRemotePlayerEntries(): Array<{ uid: string; name: string; mesh: THREE.Group }> {
    const list: Array<{ uid: string; name: string; mesh: THREE.Group }> = [];
    for (const [uid, remote] of this.remotePlayers.entries()) {
      list.push({ uid, name: remote.data.name, mesh: remote.mesh });
    }
    return list;
  }

  /**
   * 1. [교사용] 5자리 랜덤 코드로 새로운 방 생성
   */
  public async createRoom(roomName: string, teacherName: string, teacherPin: string = ''): Promise<string> {
    const user = await this.loginAnonymously();
    this.role = 'teacher';
    this.playerName = teacherName.trim() || '선생님';
    this.isHost = true;
    this.myPlotId = 0; // 교사는 전용 관리자 (구획 무제한)

    // 5자리 랜덤 숫자 코드 생성 (예: 10000 ~ 99999)
    let generatedCode = '';
    let isUnique = false;

    for (let attempts = 0; attempts < 10; attempts++) {
      generatedCode = Math.floor(10000 + Math.random() * 90000).toString();
      const checkSnap = await get(ref(this.db, `rooms/${generatedCode}/meta`));
      if (!checkSnap.exists()) {
        isUnique = true;
        break;
      }
    }

    if (!isUnique) {
      generatedCode = Math.floor(10000 + Math.random() * 90000).toString();
    }

    this.roomCode = generatedCode;
    const finalRoomTitle = roomName.trim() || `${this.playerName}의 교실 마을`;

    // 방 메타데이터 생성 (teacherPin 은 평문이 아니라 해시로 저장합니다)
    const pinHash = await hashRoomPin(this.roomCode, teacherPin);
    const roomMeta: Record<string, unknown> = {
      roomCode: this.roomCode,
      roomName: finalRoomTitle,
      hostUid: user.uid,
      teacherName: this.playerName,
      maxPlayers: 16,
      createdAt: Date.now()
    };
    if (pinHash) {
      roomMeta.teacherPinHash = pinHash;
    }
    await set(ref(this.db, `rooms/${this.roomCode}/meta`), roomMeta);

    // 교사 보관함에 방 기록 저장
    await this.saveTeacherRoomRecord(this.roomCode, finalRoomTitle, this.playerName, teacherPin.trim());

    // 교사 플레이어 등록
    await this.registerPlayerInDb(0);
    this.setupListeners();

    return this.roomCode;
  }

  /**
   * [교사용] 이전에 생성했던 마을 이어하기 (방 재개)
   */
  public async resumeRoom(roomCode: string, teacherName: string, teacherPin: string = ''): Promise<{ success: boolean; message?: string }> {
    const code = roomCode.trim();
    if (!code) return { success: false, message: '방 코드를 입력해주세요.' };

    const user = await this.loginAnonymously();
    const metaSnap = await get(ref(this.db, `rooms/${code}/meta`));

    if (!metaSnap.exists()) {
      return { success: false, message: `코드 [${code}]에 해당하는 마을을 찾을 수 없습니다.` };
    }

    const meta = metaSnap.val();
    // [보안] PIN 은 해시로 비교합니다. 예전 방(평문 teacherPin)은 그대로 호환합니다.
    const enteredPin = teacherPin.trim();
    if (enteredPin) {
      if (meta.teacherPinHash) {
        const pinHash = await hashRoomPin(code, enteredPin);
        if (!pinHash || pinHash !== meta.teacherPinHash) {
          return { success: false, message: '마을 관리 비밀번호가 일치하지 않습니다.' };
        }
      } else if (meta.teacherPin && meta.teacherPin !== enteredPin) {
        return { success: false, message: '마을 관리 비밀번호가 일치하지 않습니다.' };
      }
    }

    this.roomCode = code;
    this.role = 'teacher';
    this.playerName = teacherName.trim() || meta.teacherName || '선생님';
    this.myPlotId = 0;

    // 호스트 UID 는 방을 만들 때 정해진 값이며 규칙상 임의로 덮어쓸 수 없습니다.
    // 같은 브라우저(같은 익명 uid)로 이어하기 하면 호스트 권한이 그대로 유지되고,
    // 다른 기기에서 열면 마을은 볼 수 있지만 관리 기능(승인·추방)은 원래 기기에서 해야 합니다.
    this.isHost = !meta.hostUid || meta.hostUid === user.uid;
    if (this.isHost) {
      try {
        await update(ref(this.db, `rooms/${this.roomCode}/meta`), {
          teacherName: this.playerName
        });
      } catch (updateError) {
        console.warn('마을 메타데이터 갱신을 건너뜁니다:', updateError);
      }
    } else {
      console.warn('[보안] 이 마을의 호스트가 아닙니다. 관리 기능은 원래 기기에서 사용하세요.');
    }

    // 교사 플레이어 등록 및 동기화 시작
    await this.registerPlayerInDb(0);
    this.setupListeners();

    // 보관함 갱신
    await this.saveTeacherRoomRecord(code, meta.roomName || `${this.playerName}의 마을`, this.playerName, teacherPin.trim());

    return { success: true };
  }

  /**
   * [교사용] 교사가 생성했던 마을 목록 불러오기
   */
  public async getTeacherRooms(teacherName: string, teacherPin: string = ''): Promise<Array<{ roomCode: string; roomName: string; createdAt: number; teacherKey?: string }>> {
    // 1. Firebase rules 인증(auth != null) 필수 충족
    try {
      await this.loginAnonymously();
    } catch (e) {
      console.warn('loginAnonymously before getTeacherRooms error:', e);
    }

    const cleanTeacher = encodeURIComponent(teacherName.trim() || '선생님').replace(/\./g, '_');
    const cleanPin = encodeURIComponent(teacherPin.trim() || '1234').replace(/\./g, '_');
    const teacherKey = `${cleanTeacher}_${cleanPin}`;

    // 삭제된 방 블랙리스트 확인
    let deletedCodes: string[] = [];
    try {
      const delData = localStorage.getItem('deleted_teacher_rooms');
      if (delData) deletedCodes = JSON.parse(delData);
    } catch (e) { }

    const roomsMap = new Map<string, { roomCode: string; roomName: string; createdAt: number; teacherKey?: string }>();

    // 2. Firebase 실시간 데이터베이스 서버 조회 (우선 순위 1위)
    try {
      const snap = await get(ref(this.db, `teachers/${teacherKey}/rooms`));
      if (snap.exists()) {
        const val = snap.val();
        for (const code in val) {
          if (deletedCodes.includes(code)) {
            // 이미 삭제된 방이 Firebase에 남아있다면 즉시 서버에서도 청소
            remove(ref(this.db, `teachers/${teacherKey}/rooms/${code}`)).catch(() => { });
            remove(ref(this.db, `rooms/${code}`)).catch(() => { });
            continue;
          }
          roomsMap.set(code, { ...val[code], teacherKey });
        }
      }
    } catch (e) {
      console.warn('Firebase teacher rooms read error:', e);
    }

    // 3. 로컬스토리지 백업 데이터 조회 및 서버에 미등록된 항목이 있다면 보완 병합
    try {
      const localData = localStorage.getItem(`teacher_rooms_${teacherKey}`);
      if (localData) {
        const parsed = JSON.parse(localData);
        for (const item of parsed) {
          if (deletedCodes.includes(item.roomCode)) {
            continue;
          }
          if (!roomsMap.has(item.roomCode)) {
            roomsMap.set(item.roomCode, { ...item, teacherKey });
            // Firebase 서버에도 자동으로 복구 저장 동기화
            update(ref(this.db, `teachers/${teacherKey}/rooms/${item.roomCode}`), item).catch(() => { });
          }
        }
      }
    } catch (e) { }

    return Array.from(roomsMap.values())
      .filter(r => !deletedCodes.includes(r.roomCode))
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  /**
   * [교사용] 마을 영구 삭제
   */
  public async deleteTeacherRoom(roomCode: string, teacherName: string, teacherPin: string = '', explicitTeacherKey?: string): Promise<boolean> {
    try {
      await this.loginAnonymously();
    } catch (e) { }

    const cleanTeacher = encodeURIComponent(teacherName.trim() || '선생님').replace(/\./g, '_');
    const cleanPin = encodeURIComponent(teacherPin.trim() || '1234').replace(/\./g, '_');
    const teacherKey = explicitTeacherKey || `${cleanTeacher}_${cleanPin}`;

    // 1. 삭제 블랙리스트 등록 (절대 다시 부활하지 않도록 영구 기록)
    try {
      const deletedKey = 'deleted_teacher_rooms';
      const existing = localStorage.getItem(deletedKey);
      const list: string[] = existing ? JSON.parse(existing) : [];
      if (!list.includes(roomCode)) {
        list.push(roomCode);
        localStorage.setItem(deletedKey, JSON.stringify(list));
      }
    } catch (e) { }

    // 2. 모든 로컬스토리지 키에서 해당 방 완전 박멸
    try {
      const keysToRemove: string[] = [];
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && (k.startsWith('teacher_rooms') || k.includes('room'))) {
          keysToRemove.push(k);
        }
      }
      for (const k of keysToRemove) {
        const val = localStorage.getItem(k);
        if (val && val.includes(roomCode)) {
          try {
            const parsed = JSON.parse(val);
            if (Array.isArray(parsed)) {
              const filtered = parsed.filter((item: any) => item.roomCode !== roomCode);
              localStorage.setItem(k, JSON.stringify(filtered));
            }
          } catch (e) { }
        }
      }
    } catch (e) { }

    // 3. Firebase 실시간 데이터베이스에서 완전 삭제
    try {
      await Promise.allSettled([
        remove(ref(this.db, `rooms/${roomCode}`)),
        remove(ref(this.db, `teachers/${teacherKey}/rooms/${roomCode}`)),
        explicitTeacherKey ? remove(ref(this.db, `teachers/${explicitTeacherKey}/rooms/${roomCode}`)) : Promise.resolve(),
        remove(ref(this.db, `teachers/선생님_1234/rooms/${roomCode}`))
      ]);
      return true;
    } catch (e) {
      console.warn('Firebase deletion error (fallback to local delete):', e);
      return true;
    }
  }

  /**
   * 교사 보관함에 방 정보 저장 (Firebase & LocalStorage)
   */
  private async saveTeacherRoomRecord(roomCode: string, roomName: string, teacherName: string, teacherPin: string): Promise<void> {
    try {
      await this.loginAnonymously();
    } catch (e) { }

    const cleanTeacher = encodeURIComponent(teacherName.trim() || '선생님').replace(/\./g, '_');
    const cleanPin = encodeURIComponent(teacherPin.trim() || '1234').replace(/\./g, '_');
    const teacherKey = `${cleanTeacher}_${cleanPin}`;

    const record = {
      roomCode,
      roomName,
      teacherKey,
      createdAt: Date.now()
    };

    try {
      await update(ref(this.db, `teachers/${teacherKey}/rooms/${roomCode}`), record);
    } catch (e) {
      console.warn('Failed to save to teachers node in Firebase:', e);
    }

    try {
      const localKey = `teacher_rooms_${teacherKey}`;
      const existing = localStorage.getItem(localKey);
      let list: Array<any> = existing ? JSON.parse(existing) : [];
      list = list.filter(r => r.roomCode !== roomCode);
      list.unshift(record);
      localStorage.setItem(localKey, JSON.stringify(list));
    } catch (e) { }
  }

  /**
   * 2. [학생용] 5자리 코드로 교사 승인 요청 (대기실 진입)
   */
  public async requestJoinRoom(roomCode: string, studentName: string): Promise<{ success: boolean; message?: string }> {
    const code = roomCode.trim();
    if (!/^\d{5}$/.test(code)) {
      return { success: false, message: '방 코드는 5자리 숫자여야 합니다.' };
    }

    const user = await this.loginAnonymously();
    const metaSnap = await get(ref(this.db, `rooms/${code}/meta`));

    if (!metaSnap.exists()) {
      return { success: false, message: `코드 [${code}]에 해당하는 교실 방을 찾을 수 없습니다.` };
    }

    // 1. 강제 추방된 계정인지 검사
    const kickedSnap = await get(ref(this.db, `rooms/${code}/kicked/${user.uid}`));
    if (kickedSnap.exists() && kickedSnap.val() === true) {
      return { success: false, message: '선생님에 의해 이 교실 마을에서 추방된 계정입니다.' };
    }

    // 2. 정원 검사 (16명 - 본인 재접속 제외)
    const playersSnap = await get(ref(this.db, `rooms/${code}/players`));
    let studentCount = 0;

    if (playersSnap.exists()) {
      const players = playersSnap.val();
      for (const uid in players) {
        if (uid !== user.uid && players[uid].role === 'student') {
          studentCount++;
        }
      }
    }

    if (studentCount >= 16) {
      return { success: false, message: '해당 교실 마을은 정원(16명)이 모두 찼습니다!' };
    }

    this.roomCode = code;
    this.role = 'student';
    this.playerName = studentName.trim() || `학생_${Math.floor(Math.random() * 900) + 100}`;
    this.isHost = false;

    // 2-1. 기존 배정 대지(assignedPlots) 확인 -> 이미 입장 승인을 받았던 학생이면 대기 없이 즉시 재접속!
    const assignedPlotsRef = ref(this.db, `rooms/${code}/assignedPlots`);
    let prevPlotId: number | null = null;
    try {
      const assignedSnap = await get(assignedPlotsRef);
      if (assignedSnap.exists() && assignedSnap.val()) {
        const plots = assignedSnap.val();
        if (plots[user.uid]) {
          prevPlotId = plots[user.uid];
        }
      }
    } catch (e) {
      console.warn('assignedPlots check error:', e);
    }

    if (prevPlotId !== null) {
      // 이미 승인받았던 학생: 튕김 후 재접속이므로 교사 승인 대기 없이 즉시 입장!
      this.myPlotId = prevPlotId;
      await this.registerPlayerInDb(prevPlotId);
      this.setupListeners();
      if (this.onJoinApproved) {
        this.onJoinApproved(prevPlotId);
      }
      return { success: true };
    }

    // 3. 교사 승인 대기열(joinRequests)에 등록
    const reqRef = ref(this.db, `rooms/${code}/joinRequests/${user.uid}`);
    const reqData: JoinRequestData = {
      uid: user.uid,
      name: this.playerName,
      requestedAt: Date.now(),
      status: 'pending'
    };
    await set(reqRef, reqData);

    // 탭을 닫거나 나갈 시 요청 자동 제거
    onDisconnect(reqRef).remove();

    // 4. 교사의 승인/거절 여부 실시간 구독
    const unsubscribe = onValue(reqRef, async (snap) => {
      if (!snap.exists()) return;
      const data = snap.val() as JoinRequestData;

      if (data.status === 'approved') {
        unsubscribe();
        const assignedPlot = data.plotId || 1;
        this.myPlotId = assignedPlot;

        // 승인 완료: 실제 플레이어로 DB 등록 및 동기화 시작
        await this.registerPlayerInDb(assignedPlot);
        this.setupListeners();

        if (this.onJoinApproved) {
          this.onJoinApproved(assignedPlot);
        }
      } else if (data.status === 'rejected') {
        unsubscribe();
        await remove(reqRef);
        if (this.onJoinRejected) {
          this.onJoinRejected();
        }
      }
    });

    return { success: true };
  }

  /**
   * [학생용] 승인 대기 취소
   */
  public async cancelJoinRequest(): Promise<void> {
    if (!this.roomCode || !this.currentUser) return;
    const reqRef = ref(this.db, `rooms/${this.roomCode}/joinRequests/${this.currentUser.uid}`);
    await remove(reqRef);
  }

  /**
   * [교사용] 학생의 마을 입장 승인 및 대지 배정 (기존 대지 영구 유지 및 동시 접속 충돌 방지)
   */
  public async approveStudent(applicantUid: string): Promise<number> {
    if (!this.roomCode || this.role !== 'teacher') return 1;

    // 1. 기존 영구 배정 기록(assignedPlots) 확인 (권한 오류 시에도 승인이 멈추지 않도록 안전 보호)
    let assignedPlotsMap: Record<string, number> = {};
    const assignedPlotsRef = ref(this.db, `rooms/${this.roomCode}/assignedPlots`);
    try {
      const assignedPlotsSnap = await get(assignedPlotsRef);
      if (assignedPlotsSnap.exists()) {
        assignedPlotsMap = assignedPlotsSnap.val() || {};
      }
    } catch (e) {
      console.warn('assignedPlots read skipped (rules not updated):', e);
    }

    // 신청자의 이름 확인
    let applicantName = '';
    try {
      const reqSnap = await get(ref(this.db, `rooms/${this.roomCode}/joinRequests/${applicantUid}`));
      applicantName = reqSnap.exists() ? (reqSnap.val().name || '') : '';
    } catch (e) {
      console.warn('joinRequests read error:', e);
    }

    const trimmedName = applicantName.trim();
    const safeName = trimmedName ? encodeURIComponent(trimmedName).replace(/\./g, '_') : '';

    // [요구사항 10]: 기존에 동일한 이름으로 접속했던 기록이 있으면 100% 동일한 대지 번호로 복원
    let assignedPlot: number | null = null;
    if (safeName && assignedPlotsMap[safeName]) {
      assignedPlot = assignedPlotsMap[safeName];
    } else if (trimmedName && assignedPlotsMap[trimmedName]) {
      assignedPlot = assignedPlotsMap[trimmedName];
    } else if (applicantUid && assignedPlotsMap[applicantUid]) {
      assignedPlot = assignedPlotsMap[applicantUid];
    }

    // 2. 신규 배정 필요한 경우 (사용 중인 대지 종합 수집)
    if (!assignedPlot || assignedPlot < 1 || assignedPlot > 16) {
      const occupiedPlots = new Set<number>();

      // 1) 현재 접속 중인 플레이어들
      try {
        const playersSnap = await get(ref(this.db, `rooms/${this.roomCode}/players`));
        if (playersSnap.exists()) {
          const players = playersSnap.val();
          for (const uid in players) {
            if (players[uid].plotId) occupiedPlots.add(players[uid].plotId);
          }
        }
      } catch (e) { }

      // 2) 이전에 배정된 기록들
      for (const key in assignedPlotsMap) {
        if (typeof assignedPlotsMap[key] === 'number') {
          occupiedPlots.add(assignedPlotsMap[key]);
        }
      }

      // 1~16번 중 가장 빠른 빈 대지 배정
      assignedPlot = 1;
      for (let i = 1; i <= 16; i++) {
        if (!occupiedPlots.has(i)) {
          assignedPlot = i;
          break;
        }
      }
    }

    // 영구 배정 기록 저장 (UID와 안전하게 인코딩된 이름 모두 기록하여 다음 로그인 시 동일 배정 보장)
    try {
      const updates: Record<string, any> = {
        [applicantUid]: assignedPlot
      };
      if (safeName) {
        updates[safeName] = assignedPlot;
      }
      if (trimmedName && !/[.#$\[\]\/]/.test(trimmedName)) {
        updates[trimmedName] = assignedPlot;
      }
      await update(assignedPlotsRef, updates);
    } catch (e) {
      console.warn('assignedPlots update skipped:', e);
    }

    // 승인 상태 전송 (가장 핵심: 학생 화면이 바로 입장되도록 전송)
    const reqRef = ref(this.db, `rooms/${this.roomCode}/joinRequests/${applicantUid}`);
    await update(reqRef, {
      status: 'approved',
      plotId: assignedPlot
    });

    return assignedPlot;
  }

  /**
   * [교사용] 특정 학생의 할당 구역(대지 번호)을 일방적으로 즉시 변경/재배치
   */
  public async reassignStudentPlot(targetUid: string, targetName: string, newPlotId: number): Promise<void> {
    if (!this.roomCode || this.role !== 'teacher') return;
    const clampedPlot = Math.max(1, Math.min(16, Math.floor(newPlotId)));

    // 1. 플레이어 노드 갱신
    const playerRef = ref(this.db, `rooms/${this.roomCode}/players/${targetUid}`);
    await update(playerRef, {
      plotId: clampedPlot
    });

    // 2. 영구 대지 매핑 갱신 (보안 규칙 미적용 시에도 플레이어 설정은 완료되도록 안전 보호)
    try {
      const assignedPlotsRef = ref(this.db, `rooms/${this.roomCode}/assignedPlots`);
      const updates: Record<string, any> = {
        [targetUid]: clampedPlot
      };
      if (targetName) {
        updates[targetName] = clampedPlot;
      }
      await update(assignedPlotsRef, updates);
    } catch (e) {
      console.warn('assignedPlots reassign skipped (rules not updated):', e);
    }
  }

  /**
   * [교사용] 학생의 마을 입장 거절
   */
  public async rejectStudent(applicantUid: string): Promise<void> {
    if (!this.roomCode || this.role !== 'teacher') return;
    const reqRef = ref(this.db, `rooms/${this.roomCode}/joinRequests/${applicantUid}`);
    await update(reqRef, {
      status: 'rejected'
    });
  }

  /**
   * [교사용] 특정 학생을 교실 마을에서 강제 추방 (즉시 퇴장 및 재입장 차단)
   */
  public async kickPlayer(targetUid: string): Promise<void> {
    if (!this.roomCode || this.role !== 'teacher') return;

    // 1) 추방 목록 등록 (재입장 차단)
    const kickedRef = ref(this.db, `rooms/${this.roomCode}/kicked/${targetUid}`);
    await set(kickedRef, true);

    // 2) 플레이어 DB에서 즉시 제거
    const playerRef = ref(this.db, `rooms/${this.roomCode}/players/${targetUid}`);
    await remove(playerRef);

    // 3) 대기열에서도 제거
    const reqRef = ref(this.db, `rooms/${this.roomCode}/joinRequests/${targetUid}`);
    await remove(reqRef);
  }

  /**
   * 하위 호환용 즉시 입장 (필요 시)
   */
  public async joinRoom(roomCode: string, studentName: string): Promise<{ success: boolean; plotId?: number; message?: string }> {
    return this.requestJoinRoom(roomCode, studentName);
  }

  /**
   * DB에 플레이어 등록 및 연결 끊김 처리
   */
  private async registerPlayerInDb(plotId: number): Promise<void> {
    if (!this.currentUser || !this.roomCode) return;

    const playerRef = ref(this.db, `rooms/${this.roomCode}/players/${this.currentUser.uid}`);
    const playerData: PlayerNetworkData = {
      uid: this.currentUser.uid,
      name: this.playerName,
      role: this.role,
      plotId: plotId,
      x: 0,
      y: 10,
      z: 0,
      rotY: 0,
      currentWorld: 'town',
      isFlying: false,
      lastActive: Date.now()
    };

    await set(playerRef, playerData);

    // 사용자가 창을 닫거나 나갈 때 실시간 제거
    onDisconnect(playerRef).remove();
  }

  /**
   * 실시간 이벤트 리스너 등록
   */
  private setupListeners(): void {
    if (!this.roomCode) return;

    // 0. 연결 상태 재연결 자동 복구 리스너
    const connectedRef = ref(this.db, '.info/connected');
    onValue(connectedRef, (snap) => {
      if (snap.val() === true && this.currentUser && this.roomCode && this.myPlotId) {
        this.registerPlayerInDb(this.myPlotId);
      }
    });

    // 1. 다른 플레이어 상태 동기화
    const playersRef = ref(this.db, `rooms/${this.roomCode}/players`);
    onValue(playersRef, (snapshot) => {
      const playersList: PlayerNetworkData[] = [];
      const currentUids = new Set<string>();

      if (snapshot.exists()) {
        const val = snapshot.val();
        for (const uid in val) {
          const p: PlayerNetworkData = val[uid];
          playersList.push(p);
          currentUids.add(uid);

          if (uid === this.currentUser?.uid) {
            // 관리자(교사)에 의해 본인 닉네임이 변경된 경우 감지
            if (p.name && this.playerName !== p.name) {
              this.playerName = p.name;
              if (this.onMyNameChanged) {
                this.onMyNameChanged(p.name);
              }
            }
            // 관리자(교사)에 의해 본인 대지가 재할당된 경우 감지
            if (p.plotId && p.plotId !== this.myPlotId && this.role === 'student') {
              this.myPlotId = p.plotId;
              if (this.onMyPlotChanged) {
                this.onMyPlotChanged(p.plotId);
              }
            }
          } else {
            this.handleRemotePlayerData(p);
          }
        }
      }

      // 나간 플레이어 제거
      for (const [uid, remote] of this.remotePlayers.entries()) {
        if (!currentUids.has(uid)) {
          if (remote.bubbleTimeout) clearTimeout(remote.bubbleTimeout);
          this.scene.remove(remote.mesh);
          this.remotePlayers.delete(uid);
        }
      }

      if (this.onPlayerListUpdate) {
        this.onPlayerListUpdate(playersList);
      }
    });

    // 2. 블록 변경 델타 동기화 (새 블록 설치/파괴 감지)
    const deltasRef = ref(this.db, `rooms/${this.roomCode}/worldDeltas`);
    onChildAdded(deltasRef, (snap) => {
      this.handleIncomingBlockDelta(snap);
    });
    onChildChanged(deltasRef, (snap) => {
      this.handleIncomingBlockDelta(snap);
    });

    // 3. 교사의 마을 리셋 감지
    onChildRemoved(deltasRef, () => {
      if (this.onRoomReset) {
        this.onRoomReset();
      }
    });

    // 4. 교사의 특정 대지(구역) 초기화 감지
    const plotResetRef = ref(this.db, `rooms/${this.roomCode}/plotResetEvent`);
    onValue(plotResetRef, (snap) => {
      if (!snap.exists()) return;
      const data = snap.val();
      if (data && data.plotId && data.timestamp >= this.joinTimestamp) {
        if (this.onPlotReset) {
          this.onPlotReset(data.plotId);
        }
      }
    });

    // 5. 긍정적 언어 실시간 채팅 동기화
    const chatsRef = ref(this.db, `rooms/${this.roomCode}/chats`);
    onChildAdded(chatsRef, (snap) => {
      if (!snap.exists()) return;
      const val = snap.val() as ChatMessage;
      val.id = snap.key || '';
      if (val && val.timestamp >= this.joinTimestamp - 4000) {
        if (this.onChatMessage) {
          this.onChatMessage(val);
        }
        this.showAvatarSpeechBubble(val.senderUid, val.message);
      }
    });

    // 6. [교사용] 학생 입장 승인 대기열 실시간 감지
    if (this.role === 'teacher') {
      const joinReqRef = ref(this.db, `rooms/${this.roomCode}/joinRequests`);
      onValue(joinReqRef, (snap) => {
        const pendingList: JoinRequestData[] = [];
        if (snap.exists()) {
          const val = snap.val();
          for (const uid in val) {
            if (val[uid].status === 'pending') {
              pendingList.push(val[uid]);
            }
          }
        }
        if (this.onPendingRequestsUpdate) {
          this.onPendingRequestsUpdate(pendingList);
        }
      });
    }

    // 7. [모든 플레이어] 교사에 의한 강제 추방 실시간 감지
    if (this.currentUser) {
      const kickedRef = ref(this.db, `rooms/${this.roomCode}/kicked/${this.currentUser.uid}`);
      onValue(kickedRef, (snap) => {
        if (snap.exists() && snap.val() === true) {
          if (this.onKicked) {
            this.onKicked();
          }
        }
      });
    }

    // 8. [모든 플레이어] 환경 대재앙 상태 실시간 동기화 (홍수 & 마그마 분출)
    const disasterRef = ref(this.db, `rooms/${this.roomCode}/gameState/disaster`);
    onValue(disasterRef, (snap) => {
      if (!snap.exists()) return;
      const data = snap.val();
      if (data && typeof data.isActive === 'boolean') {
        if (this.onDisasterChange) {
          this.onDisasterChange(data.isActive);
        }
      }
    });

    // 9. [모든 플레이어] 교사가 수동 조절한 해수면 수위 실시간 동기화
    const waterLevelRef = ref(this.db, `rooms/${this.roomCode}/gameState/waterLevel`);
    onValue(waterLevelRef, (snap) => {
      if (!snap.exists()) return;
      const data = snap.val();
      if (data && typeof data.level === 'number') {
        if (this.onWaterLevelChange) {
          this.onWaterLevelChange(data.level, data.override === true);
        }
      }
    });

    // 10. [모든 플레이어] 반 전체 "숲 살리기" 공동 미션 상태 실시간 동기화
    const restorationRef = ref(this.db, `rooms/${this.roomCode}/gameState/restoration`);
    onValue(restorationRef, (snap) => {
      if (this.onRestorationChange) {
        this.onRestorationChange(snap.exists() ? (snap.val() as RestorationState) : null);
      }
    });

    // 11. [모든 플레이어] 캐릭터를 클릭해서 보낸 1:1 거래/카드 투기장 신청 실시간 수신
    if (this.currentUser) {
      const myInviteRef = ref(this.db, `rooms/${this.roomCode}/inviteRequests/${this.currentUser.uid}`);
      onValue(myInviteRef, (snap) => {
        if (!snap.exists()) return;
        const invite = snap.val() as InviteData;
        if (invite.status === 'pending' && invite.timestamp >= this.joinTimestamp - 5000) {
          if (this.onIncomingInvite) {
            this.onIncomingInvite(invite);
          }
        }
      });
    }

    // 12. [모든 플레이어] 자원 구역에 새로 심어진 나무 실시간 수신 (심은 사람 외 화면에도 생존 나무로 집계)
    const resourceTreesRef = ref(this.db, `rooms/${this.roomCode}/resourceTrees`);
    onChildAdded(resourceTreesRef, (snap) => {
      if (!snap.exists()) return;
      const tree = snap.val() as ResourceTreeDelta;
      if (this.onResourceTreePlanted) {
        this.onResourceTreePlanted(tree);
      }
    });

    // 13. [모든 플레이어] 문(DOOR) 설치/열림닫힘/제거 실시간 수신
    const doorsRef = ref(this.db, `rooms/${this.roomCode}/doors`);
    onChildAdded(doorsRef, (snap) => {
      if (!snap.exists()) return;
      if (this.onDoorChange) this.onDoorChange(snap.val() as DoorData);
    });
    onChildChanged(doorsRef, (snap) => {
      if (!snap.exists()) return;
      if (this.onDoorChange) this.onDoorChange(snap.val() as DoorData);
    });
    onChildRemoved(doorsRef, (snap) => {
      if (!snap.exists()) return;
      const door = snap.val() as DoorData;
      if (this.onDoorRemoved) this.onDoorRemoved(door.worldType, door.x, door.y, door.z);
    });
  }

  /**
   * 자원 구역에 새로 심은 나무를 다른 모든 플레이어에게도 전파 (나무 생존 카운트 동기화)
   */
  public async sendResourceTreePlanted(rootX: number, rootY: number, rootZ: number, trunkKeys: string[], leafKeys: string[]): Promise<void> {
    if (!this.roomCode) return;
    const key = `${rootX}_${rootY}_${rootZ}`;
    const treeRef = ref(this.db, `rooms/${this.roomCode}/resourceTrees/${key}`);
    const tree: ResourceTreeDelta = { rootX, rootY, rootZ, trunkKeys, leafKeys };
    try {
      await set(treeRef, tree);
    } catch (e) {
      console.warn('sendResourceTreePlanted error:', e);
    }
  }

  /**
   * 재접속/신규 참가 시, 그동안 심어진 자원 구역 나무 전체를 한 번에 불러옴
   */
  public async fetchAllResourceTrees(): Promise<ResourceTreeDelta[]> {
    if (!this.roomCode) return [];
    try {
      const snap = await get(ref(this.db, `rooms/${this.roomCode}/resourceTrees`));
      if (!snap.exists()) return [];
      const val = snap.val() as Record<string, ResourceTreeDelta>;
      return Object.values(val);
    } catch (e) {
      console.warn('fetchAllResourceTrees error:', e);
      return [];
    }
  }

  /**
   * 홍수 발생 시 "숲 살리기" 공동 미션 시작 (이미 진행 중이면 그대로 유지)
   * 벌목 홍수는 이를 처음 감지한 플레이어(학생 포함)가, 대재앙은 교사가 시작한다.
   */
  public async startRestoration(startLevel: number, kind: 'deforestation' | 'disaster'): Promise<void> {
    if (!this.roomCode || !this.currentUser) return;
    const restorationRef = ref(this.db, `rooms/${this.roomCode}/gameState/restoration`);
    const required = Math.max(1, Math.ceil((startLevel - RESTORATION_GROUND_LEVEL - 0.05) / RESTORATION_WATER_DROP));
    try {
      const result = await runTransaction(restorationRef, (cur: RestorationState | null) => {
        if (cur && cur.active) return; // 이미 모두가 함께 미션 진행 중
        const next: RestorationState = {
          active: true,
          kind,
          startLevel,
          planted: 0,
          required,
          contributors: {},
          startedAt: Date.now(),
        };
        return next;
      });
      // 새 대재앙이 시작될 때마다 수위를 자동(숲 살리기 진행도 기반) 모드로 초기화
      // (직전 대재앙에서 교사가 수동으로 고정해둔 수위가 남아있지 않도록)
      if (result.committed) {
        const waterLevelRef = ref(this.db, `rooms/${this.roomCode}/gameState/waterLevel`);
        await set(waterLevelRef, { level: startLevel, override: false, timestamp: Date.now() });
      }
    } catch (e) {
      console.warn('startRestoration error:', e);
    }
  }

  /**
   * 나무 1그루 심기 기여 (트랜잭션으로 여러 명이 동시에 심어도 정확히 누적)
   * 목표 그루 수를 채우면 미션 완료 처리 및 대재앙 상태를 모두에게 해제한다.
   */
  public async contributeTree(): Promise<void> {
    if (!this.roomCode || !this.currentUser) return;
    const uid = this.currentUser.uid;
    const name = this.playerName || (this.role === 'teacher' ? '선생님' : '플레이어');
    const restorationRef = ref(this.db, `rooms/${this.roomCode}/gameState/restoration`);
    try {
      const result = await runTransaction(restorationRef, (cur: RestorationState | null) => {
        if (!cur || !cur.active) return; // 진행 중인 홍수 없음
        cur.planted = (cur.planted || 0) + 1;
        cur.contributors = cur.contributors || {};
        const prev = cur.contributors[uid];
        cur.contributors[uid] = { name, count: (prev ? prev.count : 0) + 1 };
        cur.lastPlanterUid = uid;
        cur.lastPlanterName = name;
        if (cur.planted >= cur.required) {
          cur.active = false;
          cur.completedAt = Date.now();
        }
        return cur;
      });

      const final = result.snapshot.val() as RestorationState | null;
      if (result.committed && final && !final.active && final.completedAt && final.lastPlanterUid === uid) {
        // 마지막 나무를 심은 사람이 반 전체의 대재앙 상태를 해제 (새로 접속하는 친구도 평화 상태로 보이도록)
        await set(ref(this.db, `rooms/${this.roomCode}/gameState/disaster`), { isActive: false, timestamp: Date.now() });
        await set(ref(this.db, `rooms/${this.roomCode}/gameState/waterLevel`), { level: 1.0, override: false, timestamp: Date.now() });
      }
    } catch (e) {
      console.warn('contributeTree error:', e);
    }
  }

  /**
   * [교사용] 평화 모드 리셋 시 진행 중인 미션 취소
   */
  public async cancelRestoration(): Promise<void> {
    if (!this.roomCode || this.role !== 'teacher') return;
    const restorationRef = ref(this.db, `rooms/${this.roomCode}/gameState/restoration`);
    try {
      await update(restorationRef, { active: false, cancelledAt: Date.now() });
    } catch (e) {
      console.warn('cancelRestoration error:', e);
    }
  }

  private doorKey(worldType: WorldType, x: number, y: number, z: number): string {
    return `${worldType}_${x}_${y}_${z}`;
  }

  /** 문을 새로 설치할 때, 소유자/비밀번호 정보와 함께 등록 (아랫칸 좌표 기준) */
  public async setDoorData(worldType: WorldType, x: number, y: number, z: number, ownerUid: string, ownerName: string, password: string | null): Promise<void> {
    if (!this.roomCode) return;
    const key = this.doorKey(worldType, x, y, z);
    const door: DoorData = { worldType, x, y, z, isOpen: false, ownerUid, ownerName, password };
    try {
      await set(ref(this.db, `rooms/${this.roomCode}/doors/${key}`), door);
    } catch (e) {
      console.warn('setDoorData error:', e);
    }
  }

  /** 문을 부쉈을 때 등록 정보 제거 */
  public async removeDoor(worldType: WorldType, x: number, y: number, z: number): Promise<void> {
    if (!this.roomCode) return;
    const key = this.doorKey(worldType, x, y, z);
    try {
      await remove(ref(this.db, `rooms/${this.roomCode}/doors/${key}`));
    } catch (e) {
      console.warn('removeDoor error:', e);
    }
  }

  /** 문 열기/닫기 상태 변경 (비밀번호 검사는 호출 전 클라이언트에서 수행) */
  public async setDoorOpen(worldType: WorldType, x: number, y: number, z: number, isOpen: boolean): Promise<void> {
    if (!this.roomCode) return;
    const key = this.doorKey(worldType, x, y, z);
    try {
      await update(ref(this.db, `rooms/${this.roomCode}/doors/${key}`), { isOpen });
    } catch (e) {
      console.warn('setDoorOpen error:', e);
    }
  }

  /** 재접속/신규 참가 시, 그동안 설치된 문 전체를 한 번에 불러옴 */
  public async fetchAllDoors(): Promise<DoorData[]> {
    if (!this.roomCode) return [];
    try {
      const snap = await get(ref(this.db, `rooms/${this.roomCode}/doors`));
      if (!snap.exists()) return [];
      const val = snap.val() as Record<string, DoorData>;
      return Object.values(val);
    } catch (e) {
      console.warn('fetchAllDoors error:', e);
      return [];
    }
  }

  /**
   * 캐릭터를 클릭해서 특정 상대에게 1:1 거래/카드 투기장 신청을 보냄
   * (보내는 쪽이 roomId를 이미 점유한 상태에서 호출, 상대의 응답을 임시로 구독)
   */
  public async sendInvite(toUid: string, toName: string, type: 'trade' | 'arena', roomId: number): Promise<void> {
    if (!this.roomCode || !this.currentUser) return;

    if (this.inviteResponseUnsubscribe) {
      this.inviteResponseUnsubscribe();
      this.inviteResponseUnsubscribe = undefined;
    }

    const inviteRef = ref(this.db, `rooms/${this.roomCode}/inviteRequests/${toUid}`);
    const invite: InviteData = {
      type,
      roomId,
      fromUid: this.currentUser.uid,
      fromName: this.playerName || (this.role === 'teacher' ? '선생님' : '플레이어'),
      toUid,
      toName,
      timestamp: Date.now(),
      status: 'pending'
    };
    await set(inviteRef, invite);
    onDisconnect(inviteRef).remove();

    // 상대방의 수락/거절 응답을 실시간으로 구독 (내가 보낸 신청이므로 내가 직접 구독)
    const unsubscribe = onValue(inviteRef, (snap) => {
      if (!snap.exists()) return;
      const data = snap.val() as InviteData;
      if (data.status === 'accepted' || data.status === 'declined') {
        unsubscribe();
        if (this.inviteResponseUnsubscribe === unsubscribe) {
          this.inviteResponseUnsubscribe = undefined;
        }
        if (this.onInviteResponse) {
          this.onInviteResponse(data);
        }
        remove(inviteRef).catch(() => { });
      }
    });
    this.inviteResponseUnsubscribe = unsubscribe;
  }

  /**
   * 받은 1:1 신청에 수락/거절로 응답
   */
  public async respondToInvite(accept: boolean): Promise<void> {
    if (!this.roomCode || !this.currentUser) return;
    const inviteRef = ref(this.db, `rooms/${this.roomCode}/inviteRequests/${this.currentUser.uid}`);
    await update(inviteRef, { status: accept ? 'accepted' : 'declined' });
  }

  /**
   * [보낸 쪽 전용] 상대 응답이 없어 시간 초과로 신청을 스스로 취소할 때 사용
   */
  public async cancelInvite(toUid: string): Promise<void> {
    if (!this.roomCode) return;
    if (this.inviteResponseUnsubscribe) {
      this.inviteResponseUnsubscribe();
      this.inviteResponseUnsubscribe = undefined;
    }
    const inviteRef = ref(this.db, `rooms/${this.roomCode}/inviteRequests/${toUid}`);
    await remove(inviteRef).catch(() => { });
  }

  private handleIncomingBlockDelta(snap: DataSnapshot): void {
    if (!snap.exists()) return;
    const delta = snap.val() as BlockDeltaData;
    // 내가 놓은 것이 아니거나 최신 동기화 시 콜백 호출
    if (this.onBlockUpdate) {
      this.onBlockUpdate(delta);
    }
  }

  /**
   * 블록 설치 / 파괴 실시간 전송
   */
  public async sendBlockDelta(worldType: WorldType, x: number, y: number, z: number, blockType: BlockType): Promise<void> {
    if (!this.roomCode || !this.currentUser) return;

    const blockKey = `${worldType}_${Math.floor(x)}_${Math.floor(y)}_${Math.floor(z)}`;
    const blockRef = ref(this.db, `rooms/${this.roomCode}/worldDeltas/${blockKey}`);

    const delta: BlockDeltaData = {
      worldType,
      x: Math.floor(x),
      y: Math.floor(y),
      z: Math.floor(z),
      blockType,
      placedBy: this.playerName
    };

    await set(blockRef, delta);
  }

  /**
   * 서버(Firebase)에 저장된 해당 방의 모든 블록 변경 내역(worldDeltas) 일괄 조회
   */
  public async fetchAllWorldDeltas(): Promise<Record<string, BlockDeltaData> | null> {
    if (!this.roomCode) return null;
    try {
      const snap = await get(ref(this.db, `rooms/${this.roomCode}/worldDeltas`));
      if (snap.exists()) {
        return snap.val() as Record<string, BlockDeltaData>;
      }
    } catch (err) {
      console.warn('fetchAllWorldDeltas error:', err);
    }
    return null;
  }

  /**
   * 교사 전용: 특정 10x10 구획(대지)의 건축물 초기화 (장난/훼손 복구)
   */
  public async sendPlotReset(plotId: number, plot: PlotInfo): Promise<void> {
    if (!this.roomCode || this.role !== 'teacher') return;

    // 1) plotResetEvent 브로드캐스트
    await set(ref(this.db, `rooms/${this.roomCode}/plotResetEvent`), {
      plotId,
      timestamp: Date.now()
    });

    // 2) Firebase DB 상의 해당 구역 내 worldDeltas 일괄 삭제
    try {
      const deltasSnap = await get(ref(this.db, `rooms/${this.roomCode}/worldDeltas`));
      if (deltasSnap.exists()) {
        const deltas = deltasSnap.val();
        const updates: Record<string, null> = {};

        for (const key in deltas) {
          const d = deltas[key] as BlockDeltaData;
          if (
            d.worldType === 'town' &&
            d.x >= plot.minX && d.x <= plot.maxX &&
            d.z >= plot.minZ && d.z <= plot.maxZ
          ) {
            updates[`rooms/${this.roomCode}/worldDeltas/${key}`] = null;
          }
        }

        if (Object.keys(updates).length > 0) {
          await update(ref(this.db), updates);
        }
      }
    } catch (err) {
      console.warn('Failed to clean up plot deltas from Firebase:', err);
    }
  }

  /**
   * 교사 전용: 마을 건축물 전체 초기화 (월드 델타 삭제)
   */
  public async resetVillage(): Promise<void> {
    if (!this.roomCode || this.role !== 'teacher') return;
    const deltasRef = ref(this.db, `rooms/${this.roomCode}/worldDeltas`);
    await remove(deltasRef);
  }

  /**
   * 내 위치와 회전각 실시간 전송 (100ms 쓰로틀링)
   */
  public updateMyPosition(x: number, y: number, z: number, rotY: number, currentWorld: WorldType, isFlying: boolean, isCrouching: boolean = false): void {
    if (!this.roomCode || !this.currentUser) return;

    const now = performance.now();
    if (now - this.lastSendTime < this.sendIntervalMs) return;
    this.lastSendTime = now;

    const playerRef = ref(this.db, `rooms/${this.roomCode}/players/${this.currentUser.uid}`);
    update(playerRef, {
      x: Number(x.toFixed(2)),
      y: Number(y.toFixed(2)),
      z: Number(z.toFixed(2)),
      rotY: Number(rotY.toFixed(2)),
      currentWorld,
      isFlying,
      isCrouching,
      lastActive: Date.now()
    }).catch(() => { });
  }

  public isNameTagsVisible: boolean = true;

  public setNameTagsVisible(visible: boolean): void {
    this.isNameTagsVisible = visible;
    for (const [, remote] of this.remotePlayers.entries()) {
      const sprite = remote.mesh.getObjectByName('nameSprite');
      if (sprite) {
        sprite.visible = visible;
      }
    }
  }

  /**
   * 원격 플레이어 데이터 수신 처리 (아바타 생성 및 위치 갱신)
   */
  private handleRemotePlayerData(data: PlayerNetworkData): void {
    let remote = this.remotePlayers.get(data.uid);

    if (!remote) {
      const mesh = this.createPlayerAvatar(data.name, data.role, data.plotId);
      this.scene.add(mesh);
      remote = {
        data,
        mesh,
        // [지시사항 1]: data.y(시선/카메라 높이)에서 playerHeight(1.8)를 빼서 발이 지면(y=0)에 딱 닿도록 보정
        targetPos: new THREE.Vector3(data.x, data.y - 1.8, data.z),
        targetRotY: data.rotY
      };
      this.remotePlayers.set(data.uid, remote);
    } else {
      // 닉네임 또는 대지 번호가 관리자에 의해 변경되었으면 3D 명찰 즉시 교체
      if (remote.data.name !== data.name || remote.data.plotId !== data.plotId) {
        const oldSprite = remote.mesh.getObjectByName('nameSprite');
        if (oldSprite) remote.mesh.remove(oldSprite);
        const labelText = data.role === 'teacher' ? `👑 ${data.name} (선생님)` : `🧑‍🎓 ${data.name} (#${data.plotId} 대지)`;
        const newSprite = this.createNameSprite(labelText, data.role === 'teacher');
        newSprite.name = 'nameSprite';
        newSprite.position.y = 2.15;
        newSprite.visible = this.isNameTagsVisible;
        remote.mesh.add(newSprite);
      }
    }

    remote.data = data;
    // [지시사항 1]: 실시간 위치 보간 시에도 발바닥이 블록 표면에 완벽 밀착되도록 y - 1.8 적용
    remote.targetPos.set(data.x, data.y - (data.isCrouching ? 1.35 : 1.8), data.z);
    remote.targetRotY = data.rotY;

    // [요구사항 9]: 앉아있을 때 아바타 높이 스케일 축소
    if (data.isCrouching) {
      remote.mesh.scale.set(1.0, 0.75, 1.0);
    } else {
      remote.mesh.scale.set(1.0, 1.0, 1.0);
    }

    // 다른 월드에 있으면 보이지 않게 처리
    remote.mesh.visible = true;
  }

  /**
   * 귀여운 3D 복셀 아바타 & 3D 닉네임 라벨 생성
   * 발바닥이 y=0(지면)에 완벽하게 일치하도록 정밀 좌표 정렬
   */
  private createPlayerAvatar(name: string, role: string, plotId: number): THREE.Group {
    const group = new THREE.Group();

    // 역할별 색상 (교사: 골드/보라, 학생: 시원한 청록/파랑)
    const bodyColor = role === 'teacher' ? 0x8b5cf6 : 0x0ea5e9;
    const pantsColor = role === 'teacher' ? 0x4c1d95 : 0x0369a1;

    // 1. 다리 (양쪽) - 높이 0.65, 중심 Y=0.325 -> 발바닥 밑창이 정확히 Y=0.00에 닿음!
    const legGeo = new THREE.BoxGeometry(0.22, 0.65, 0.25);
    const legMat = new THREE.MeshLambertMaterial({ color: pantsColor });

    const leftLeg = new THREE.Mesh(legGeo, legMat);
    leftLeg.position.set(-0.13, 0.325, 0);
    group.add(leftLeg);

    const rightLeg = new THREE.Mesh(legGeo, legMat);
    rightLeg.position.set(0.13, 0.325, 0);
    group.add(rightLeg);

    // 2. 몸통 - 높이 0.7, Y=0.65(다리 위) + 0.35 = 1.00
    const bodyGeo = new THREE.BoxGeometry(0.5, 0.7, 0.3);
    const bodyMat = new THREE.MeshLambertMaterial({ color: bodyColor });
    const body = new THREE.Mesh(bodyGeo, bodyMat);
    body.position.y = 1.00;
    group.add(body);

    // 3. 팔 (양쪽)
    const armGeo = new THREE.BoxGeometry(0.2, 0.65, 0.25);
    const armMat = new THREE.MeshLambertMaterial({ color: bodyColor });

    const leftArm = new THREE.Mesh(armGeo, armMat);
    leftArm.position.set(-0.35, 1.00, 0);
    group.add(leftArm);

    const rightArm = new THREE.Mesh(armGeo, armMat);
    rightArm.position.set(0.35, 1.00, 0);
    group.add(rightArm);

    // 4. 머리 (Box) - 높이 0.5, Y=1.35(몸통 위) + 0.25 = 1.60
    const headGeo = new THREE.BoxGeometry(0.5, 0.5, 0.5);
    const headMat = new THREE.MeshLambertMaterial({ color: 0xffdbac });
    const head = new THREE.Mesh(headGeo, headMat);
    head.position.y = 1.60;
    group.add(head);

    // 모자/머리카락
    const hatGeo = new THREE.BoxGeometry(0.54, 0.2, 0.54);
    const hatMat = new THREE.MeshLambertMaterial({ color: role === 'teacher' ? 0xf59e0b : 0x334155 });
    const hat = new THREE.Mesh(hatGeo, hatMat);
    hat.position.y = 1.80;
    group.add(hat);

    // 5. 머리 위 3D 닉네임 라벨 (Canvas 기반 스프라이트)
    const labelText = role === 'teacher' ? `👑 ${name} (선생님)` : `🧑‍🎓 ${name} (#${plotId} 대지)`;
    const nameSprite = this.createNameSprite(labelText, role === 'teacher');
    nameSprite.name = 'nameSprite';
    nameSprite.position.y = 2.15;
    nameSprite.visible = this.isNameTagsVisible;
    group.add(nameSprite);

    return group;
  }

  /**
   * 머리 위에 띄울 3D 말풍선 생성 및 4.5초 뒤 자동 제거
   */
  public showAvatarSpeechBubble(senderUid: string, message: string): void {
    const remote = this.remotePlayers.get(senderUid);
    if (!remote) return;

    if (remote.speechBubble) {
      remote.mesh.remove(remote.speechBubble);
      if (remote.bubbleTimeout) clearTimeout(remote.bubbleTimeout);
    }

    const canvas = document.createElement('canvas');
    canvas.width = 440;
    canvas.height = 120;
    const ctx = canvas.getContext('2d')!;

    // 말풍선 배경
    ctx.fillStyle = 'rgba(255, 255, 255, 0.95)';
    ctx.strokeStyle = '#10b981';
    ctx.lineWidth = 5;

    ctx.beginPath();
    ctx.roundRect(10, 10, canvas.width - 20, canvas.height - 35, 18);
    ctx.fill();
    ctx.stroke();

    // 말풍선 꼬리표
    ctx.beginPath();
    ctx.moveTo(canvas.width / 2 - 15, canvas.height - 25);
    ctx.lineTo(canvas.width / 2, canvas.height - 5);
    ctx.lineTo(canvas.width / 2 + 15, canvas.height - 25);
    ctx.closePath();
    ctx.fillStyle = 'rgba(255, 255, 255, 0.95)';
    ctx.fill();
    ctx.stroke();

    // 텍스트 출력
    ctx.font = 'bold 24px "Pretendard", sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = '#0f172a';
    ctx.fillText(message, canvas.width / 2, (canvas.height - 35) / 2 + 10);

    const texture = new THREE.CanvasTexture(canvas);
    texture.minFilter = THREE.LinearFilter;
    const spriteMat = new THREE.SpriteMaterial({ map: texture, depthTest: false });
    const bubble = new THREE.Sprite(spriteMat);
    bubble.scale.set(2.0, 0.55, 1.0);
    bubble.position.y = 2.65;

    remote.speechBubble = bubble;
    remote.mesh.add(bubble);

    remote.bubbleTimeout = setTimeout(() => {
      if (remote.speechBubble) {
        remote.mesh.remove(remote.speechBubble);
        remote.speechBubble = undefined;
      }
    }, 4500);
  }

  /**
   * 관리자(교사) 전용: 학생 닉네임 강제 변경
   */
  public async changePlayerName(targetUid: string, newName: string): Promise<void> {
    if (!this.roomCode || this.role !== 'teacher') return;
    const cleanName = newName.trim();
    if (!cleanName) return;

    // 1. players 노드 업데이트
    const playerRef = ref(this.db, `rooms/${this.roomCode}/players/${targetUid}`);
    await update(playerRef, { name: cleanName });

    // 2. joinRequests 노드 갱신
    try {
      const reqRef = ref(this.db, `rooms/${this.roomCode}/joinRequests/${targetUid}`);
      await update(reqRef, { name: cleanName });
    } catch (e) { }

    if (this.currentUser?.uid === targetUid) {
      this.playerName = cleanName;
    }
  }

  /**
   * [교사용] 환경 대재앙 상태 실시간 전송 (학생 화면에도 즉시 동기화)
   */
  public async sendDisasterState(isActive: boolean): Promise<void> {
    if (!this.roomCode || this.role !== 'teacher') return;
    const disasterRef = ref(this.db, `rooms/${this.roomCode}/gameState/disaster`);
    await set(disasterRef, {
      isActive,
      timestamp: Date.now()
    });
  }

  /**
   * [지시사항 2]: 교사용 수동 조절 해수면 수위 실시간 전송 (학생 화면에도 즉시 동기화)
   * override=true: 대재앙 중이어도 "숲 살리기" 자동 수위 계산을 무시하고 이 값을 그대로 유지
   * override=false: 다시 학생들이 심은 나무 수에 따라 수위가 자동으로 계산되도록 전환
   */
  public async sendWaterLevel(level: number, override: boolean = true): Promise<void> {
    if (!this.roomCode || this.role !== 'teacher') return;
    const waterLevelRef = ref(this.db, `rooms/${this.roomCode}/gameState/waterLevel`);
    await set(waterLevelRef, {
      level: Number(level.toFixed(1)),
      override,
      timestamp: Date.now()
    });
  }

  /**
   * 긍정적인 언어로 된 멘트 채팅 전송
   */
  public async sendChatMessage(message: string): Promise<void> {
    if (!this.roomCode || !this.currentUser) return;
    const cleanMsg = message.trim();
    if (!cleanMsg) return;

    const chatsRef = ref(this.db, `rooms/${this.roomCode}/chats`);
    const newChatRef = push(chatsRef);
    const chatData: Omit<ChatMessage, 'id'> = {
      senderUid: this.currentUser.uid,
      senderName: this.playerName,
      role: this.role,
      message: cleanMsg,
      timestamp: Date.now()
    };
    await set(newChatRef, chatData);
  }

  /**
   * 머리 위에 띄울 고해상도 텍스트 스프라이트
   */
  private createNameSprite(text: string, isTeacher: boolean): THREE.Sprite {
    const canvas = document.createElement('canvas');
    canvas.width = 384;
    canvas.height = 96;
    const ctx = canvas.getContext('2d')!;

    // 둥근 사각형 배경
    ctx.fillStyle = isTeacher ? 'rgba(124, 58, 237, 0.85)' : 'rgba(15, 23, 42, 0.85)';
    ctx.strokeStyle = isTeacher ? '#f59e0b' : '#38bdf8';
    ctx.lineWidth = 4;

    const r = 20;
    ctx.beginPath();
    ctx.roundRect(10, 10, canvas.width - 20, canvas.height - 20, r);
    ctx.fill();
    ctx.stroke();

    // 텍스트
    ctx.font = 'bold 30px "Pretendard", sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = '#ffffff';
    ctx.fillText(text, canvas.width / 2, canvas.height / 2);

    const texture = new THREE.CanvasTexture(canvas);
    texture.minFilter = THREE.LinearFilter;
    const spriteMat = new THREE.SpriteMaterial({ map: texture, depthTest: false });
    const sprite = new THREE.Sprite(spriteMat);
    sprite.scale.set(1.6, 0.4, 1.0);

    return sprite;
  }

  /**
   * 매 프레임 원격 플레이어 부드러운 이동 (Lerp 보간)
   */
  public update(delta: number, localWorldType: WorldType): void {
    const lerpFactor = Math.min(1.0, delta * 12);

    for (const [, remote] of this.remotePlayers.entries()) {
      // 같은 월드에 있을 때만 아바타 표시
      if (remote.data.currentWorld !== localWorldType) {
        remote.mesh.visible = false;
        continue;
      }
      remote.mesh.visible = true;

      // 위치 선형 보간 (부드러운 움직임)
      remote.mesh.position.lerp(remote.targetPos, lerpFactor);

      // 회전각 보간
      remote.mesh.rotation.y = THREE.MathUtils.lerp(
        remote.mesh.rotation.y,
        remote.targetRotY,
        lerpFactor
      );
    }
  }

  /**
   * 방 나가기 및 자원 정리
   */
  public async leaveRoom(): Promise<void> {
    if (this.roomCode && this.currentUser) {
      await remove(ref(this.db, `rooms/${this.roomCode}/players/${this.currentUser.uid}`));
    }
    for (const [, remote] of this.remotePlayers.entries()) {
      this.scene.remove(remote.mesh);
    }
    this.remotePlayers.clear();
    this.roomCode = '';
  }
}
