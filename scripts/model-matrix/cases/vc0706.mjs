const JPEG1 = '/9j/4AAQSkZJRgABAQAAAQABAAALMFV6n8TpDjNYfaLH7BE2W4Clyu8UOV6DqP/Z';  // 48 字节，字节和 4824
const JPEG2 = '/9j/2wc8cabbEEV6r+QZToO47SJXjMH2K2CVyv80aZ7TCD1yp9wRRnuw5RpPhLnuI1iNwvcsYZbLADVqn9QJPnOo3RJHfP/Z';  // 72 字节，字节和 9580
export default {
  model: 'vc0706',
  library: { name: 'Adafruit VC0706 Serial Camera Library', version: '1.2.2', why: 'Adafruit VC0706：TTL 串口摄像头（VC0706/PTC06）唯一主流库，模块厂示例 Snapshot 用它' },
  libs: ['Adafruit VC0706 Serial Camera Library@1.2.2', 'SD@1.3.0'],
  device: (p) => ({ type: 'vc0706', pins: { tx: p.TX1, rx: p.RX1 }, baud: 38400 }),
  stimuli: () => [{ at: 0, device: 'part', action: 'frame', data: JPEG1 }],
  steps: [{ on: '^MM first', send: { action: 'frame', data: JPEG2 } }],
  // 帧长、头两个字节（FF D8）、整帧字节和；写配置 setImageSize(160x120 = 0x22) 后 getImageSize 读回
  expect: { size: [34], first: [48, 255, 216, 4824], second: [72, 255, 216, 9580] },
  checks: () => [{ device: 'part', path: 'imageSize', equals: 34 }, { device: 'part', path: 'captures', equals: 2 }],
  duration: '8s',
};
