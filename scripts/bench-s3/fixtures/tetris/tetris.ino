static const int benchEdit = 0;
// ===== INCLUDES =====
#include <Arduino.h>
#include <SPI.h>
#include <esp_system.h>

// ===== DEFINES =====
#define PIN_BUZZER 6
#define PIN_BTN_CENTER 1
#define PIN_BTN_DOWN 2
#define PIN_BTN_ROTATE 43
#define PIN_BTN_RIGHT 4
#define PIN_BTN_LEFT 3
#define PIN_LCD_RST 8
#define PIN_LCD_DC 44
#define PIN_LCD_CS 5
#define PIN_LCD_MOSI 9
#define PIN_LCD_SCK 7
#define LCD_W 170
#define LCD_H 320
#define LCD_X_OFFSET 35
#define LCD_Y_OFFSET 0

#define BOARD_W 10
#define BOARD_H 20
#define CELL 15
#define BOARD_X 10
#define BOARD_Y 18

#define COL_BG 0x0841
#define COL_GRID 0x2104
#define COL_TEXT 0xFFFF
#define COL_DIM 0x8410
#define COL_ACCENT 0x07FF
#define COL_WARN 0xFD20

// ===== GLOBALS =====
enum GameState { TITLE, PLAYING, PAUSED, GAMEOVER };

struct Button {
  bool raw;
  bool stable;
  uint32_t changedAt;
  uint32_t nextRepeat;
  uint32_t pressAt;
  bool longHandled;
};

Button btnLeft = {false, false, 0, 0, 0, false};
Button btnRight = {false, false, 0, 0, 0, false};
Button btnRotate = {false, false, 0, 0, 0, false};
Button btnDown = {false, false, 0, 0, 0, false};
Button btnCenter = {false, false, 0, 0, 0, false};

static uint16_t pxBuf[LCD_W];
static uint16_t cellBuf[CELL * CELL];

static uint16_t rotShape[7][4];
static uint8_t board[BOARD_H][BOARD_W];
static uint8_t bag[7];
static uint8_t bagPos = 7;

static uint8_t curType = 0;
static uint8_t nextType = 0;
static uint8_t curRot = 0;
static int curX = 3;
static int curY = 0;

static uint32_t score = 0;
static uint16_t lines = 0;
static uint8_t level = 1;
static GameState state = TITLE;

static uint32_t lastFallMs = 0;
static uint32_t lastStatusMs = 0;
static bool statusDirty = false;

static bool toneActive = false;
static uint32_t toneEndMs = 0;

static const uint16_t PIECE_COLOR[8] = {
  0x0000, 0x07FF, 0xFFE0, 0xA81F, 0x07E0, 0xF800, 0x001F, 0xFD20
};

// 5x7 ASCII: space, 0-9, A-Z, ':', '-'
static const uint8_t FONT5X7[39][5] PROGMEM = {
  {0x00, 0x00, 0x00, 0x00, 0x00},
  {0x3E, 0x51, 0x49, 0x45, 0x3E},
  {0x00, 0x42, 0x7F, 0x40, 0x00},
  {0x42, 0x61, 0x51, 0x49, 0x46},
  {0x21, 0x41, 0x45, 0x4B, 0x31},
  {0x18, 0x14, 0x12, 0x7F, 0x10},
  {0x27, 0x45, 0x45, 0x45, 0x39},
  {0x3C, 0x4A, 0x49, 0x49, 0x30},
  {0x01, 0x71, 0x09, 0x05, 0x03},
  {0x36, 0x49, 0x49, 0x49, 0x36},
  {0x06, 0x49, 0x49, 0x29, 0x1E},
  {0x7E, 0x11, 0x11, 0x11, 0x7E},
  {0x7F, 0x49, 0x49, 0x49, 0x36},
  {0x3E, 0x41, 0x41, 0x41, 0x22},
  {0x7F, 0x41, 0x41, 0x22, 0x1C},
  {0x7F, 0x49, 0x49, 0x49, 0x41},
  {0x7F, 0x09, 0x09, 0x09, 0x01},
  {0x3E, 0x41, 0x49, 0x49, 0x7A},
  {0x7F, 0x08, 0x08, 0x08, 0x7F},
  {0x00, 0x41, 0x7F, 0x41, 0x00},
  {0x20, 0x40, 0x41, 0x3F, 0x01},
  {0x7F, 0x08, 0x14, 0x22, 0x41},
  {0x7F, 0x40, 0x40, 0x40, 0x40},
  {0x7F, 0x02, 0x0C, 0x02, 0x7F},
  {0x7F, 0x04, 0x08, 0x10, 0x7F},
  {0x3E, 0x41, 0x41, 0x41, 0x3E},
  {0x7F, 0x09, 0x09, 0x09, 0x06},
  {0x3E, 0x41, 0x51, 0x21, 0x5E},
  {0x7F, 0x09, 0x19, 0x29, 0x46},
  {0x46, 0x49, 0x49, 0x49, 0x31},
  {0x01, 0x01, 0x7F, 0x01, 0x01},
  {0x3F, 0x40, 0x40, 0x40, 0x3F},
  {0x1F, 0x20, 0x40, 0x20, 0x1F},
  {0x3F, 0x40, 0x38, 0x40, 0x3F},
  {0x63, 0x14, 0x08, 0x14, 0x63},
  {0x07, 0x08, 0x70, 0x08, 0x07},
  {0x61, 0x51, 0x49, 0x45, 0x43},
  {0x00, 0x36, 0x36, 0x00, 0x00},
  {0x08, 0x08, 0x08, 0x08, 0x08}
};

// ===== DECLARATIONS =====
void lcdCmd(uint8_t cmd);
void lcdData(uint8_t data);
void lcdData16(uint16_t value);
void setWindow(int x0, int y0, int x1, int y1);
void fillRect(int x, int y, int w, int h, uint16_t color);
void drawCell(int x, int y, uint16_t color);
void drawText(int x, int y, const char *text, uint16_t color, uint16_t bg, uint8_t scale);
void drawTextCentered(int y, const char *text, uint16_t color, uint16_t bg, uint8_t scale);
void fillScreen(uint16_t color);
void lcdInit();
void initShapes();
uint16_t rotateCW(uint16_t mask);
void drawStatus();
void drawMiniPiece(uint8_t type, int x, int y);
void drawBoardAll();
void drawPiece();
void erasePiece();
bool collides(uint8_t type, uint8_t rot, int px, int py);
uint8_t nextFromBag();
void startGame();
void spawnPiece();
void lockPiece();
int clearLines();
bool stepDown(bool awardPoint);
void moveHorizontal(int dx);
void rotatePiece();
void hardDrop();
void gameOver();
void drawTitle();
void drawPauseOverlay();
void drawGameOverOverlay();
void beep(uint16_t freq, uint16_t ms);
void updateBeep(uint32_t now);
int pollButton(Button &b, uint32_t now);
void handleButtons(uint32_t now);
int fallIntervalMs();
void pauseGame();
void resumeGame();
void shortCenter();
void longCenter();

// ===== SETUP =====
void setup() {
  Serial.begin(115200);

  pinMode(PIN_BTN_LEFT, INPUT_PULLUP);
  pinMode(PIN_BTN_RIGHT, INPUT_PULLUP);
  pinMode(PIN_BTN_ROTATE, INPUT_PULLUP);
  pinMode(PIN_BTN_DOWN, INPUT_PULLUP);
  pinMode(PIN_BTN_CENTER, INPUT_PULLUP);

  pinMode(PIN_LCD_CS, OUTPUT);
  digitalWrite(PIN_LCD_CS, HIGH);
  pinMode(PIN_LCD_DC, OUTPUT);
  pinMode(PIN_LCD_RST, OUTPUT);

  ledcAttach(PIN_BUZZER, 2000, 8);
  ledcWrite(PIN_BUZZER, 255);

  SPI.begin(PIN_LCD_SCK, -1, PIN_LCD_MOSI, -1);
  SPI.beginTransaction(SPISettings(40000000, MSBFIRST, SPI_MODE0));

  initShapes();
  lcdInit();
  drawTitle();
  state = TITLE;
  lastStatusMs = millis();
}

// ===== LOOP =====
void loop() {
  uint32_t now = millis();
  handleButtons(now);

  if (state == PLAYING && (uint32_t)(now - lastFallMs) >= (uint32_t)fallIntervalMs()) {
    stepDown(false);
    lastFallMs = now;
  }

  if (statusDirty && (uint32_t)(now - lastStatusMs) >= 100) {
    drawStatus();
    statusDirty = false;
    lastStatusMs = now;
  }

  updateBeep(now);
  delay(5);
}

// ===== FUNCTIONS =====
static inline uint16_t swap16(uint16_t v) {
  return (uint16_t)((v >> 8) | (v << 8));
}

static uint16_t darken(uint16_t c) {
  uint16_t r = (c >> 11) & 0x1F;
  uint16_t g = (c >> 5) & 0x3F;
  uint16_t b = c & 0x1F;
  r = (r * 2) / 3;
  g = (g * 2) / 3;
  b = (b * 2) / 3;
  return (uint16_t)((r << 11) | (g << 5) | b);
}

void lcdCmd(uint8_t cmd) {
  digitalWrite(PIN_LCD_CS, LOW);
  digitalWrite(PIN_LCD_DC, LOW);
  SPI.transfer(cmd);
  digitalWrite(PIN_LCD_CS, HIGH);
}

void lcdData(uint8_t data) {
  digitalWrite(PIN_LCD_CS, LOW);
  digitalWrite(PIN_LCD_DC, HIGH);
  SPI.transfer(data);
  digitalWrite(PIN_LCD_CS, HIGH);
}

void lcdData16(uint16_t value) {
  lcdData((uint8_t)(value >> 8));
  lcdData((uint8_t)(value & 0xFF));
}

void setWindow(int x0, int y0, int x1, int y1) {
  lcdCmd(0x2A);
  lcdData16((uint16_t)(x0 + LCD_X_OFFSET));
  lcdData16((uint16_t)(x1 + LCD_X_OFFSET));
  lcdCmd(0x2B);
  lcdData16((uint16_t)(y0 + LCD_Y_OFFSET));
  lcdData16((uint16_t)(y1 + LCD_Y_OFFSET));
  lcdCmd(0x2C);
}

void fillRect(int x, int y, int w, int h, uint16_t color) {
  if (w <= 0 || h <= 0) return;
  if (x < 0) { w += x; x = 0; }
  if (y < 0) { h += y; y = 0; }
  if (x + w > LCD_W) w = LCD_W - x;
  if (y + h > LCD_H) h = LCD_H - y;
  if (w <= 0 || h <= 0) return;

  uint16_t swapped = swap16(color);
  for (int i = 0; i < w; ++i) pxBuf[i] = swapped;

  setWindow(x, y, x + w - 1, y + h - 1);
  digitalWrite(PIN_LCD_CS, LOW);
  digitalWrite(PIN_LCD_DC, HIGH);
  for (int r = 0; r < h; ++r) {
    SPI.writeBytes((const uint8_t *)pxBuf, (size_t)w * 2);
  }
  digitalWrite(PIN_LCD_CS, HIGH);
}

void drawCell(int x, int y, uint16_t color) {
  uint16_t fill = swap16(color);
  uint16_t border = swap16(color == COL_BG ? COL_GRID : darken(color));
  for (int r = 0; r < CELL; ++r) {
    for (int c = 0; c < CELL; ++c) {
      bool edge = (r == 0 || r == CELL - 1 || c == 0 || c == CELL - 1);
      cellBuf[r * CELL + c] = edge ? border : fill;
    }
  }
  setWindow(x, y, x + CELL - 1, y + CELL - 1);
  digitalWrite(PIN_LCD_CS, LOW);
  digitalWrite(PIN_LCD_DC, HIGH);
  SPI.writeBytes((const uint8_t *)cellBuf, sizeof(cellBuf));
  digitalWrite(PIN_LCD_CS, HIGH);
}

static uint8_t fontIndex(char ch) {
  if (ch == ' ') return 0;
  if (ch >= '0' && ch <= '9') return 1 + (ch - '0');
  if (ch >= 'A' && ch <= 'Z') return 11 + (ch - 'A');
  if (ch == ':') return 37;
  if (ch == '-') return 38;
  return 0;
}

void drawText(int x, int y, const char *text, uint16_t color, uint16_t bg, uint8_t scale) {
  if (scale < 1) scale = 1;
  int len = (int)strlen(text);
  fillRect(x, y, len * 6 * scale, 8 * scale, bg);
  int cx = x;
  for (int i = 0; i < len; ++i) {
    uint8_t idx = fontIndex(text[i]);
    for (int col = 0; col < 5; ++col) {
      uint8_t bits = pgm_read_byte(&FONT5X7[idx][col]);
      for (int row = 0; row < 7; ++row) {
        if (bits & (1 << row)) {
          fillRect(cx + col * scale, y + row * scale, scale, scale, color);
        }
      }
    }
    cx += 6 * scale;
  }
}

void drawTextCentered(int y, const char *text, uint16_t color, uint16_t bg, uint8_t scale) {
  int len = (int)strlen(text);
  int width = len * 6 * scale - scale;
  int x = (LCD_W - width) / 2;
  if (x < 0) x = 0;
  drawText(x, y, text, color, bg, scale);
}

void fillScreen(uint16_t color) {
  fillRect(0, 0, LCD_W, LCD_H, color);
}

void lcdInit() {
  digitalWrite(PIN_LCD_RST, LOW);
  delay(20);
  digitalWrite(PIN_LCD_RST, HIGH);
  delay(120);

  lcdCmd(0x01);
  delay(150);
  lcdCmd(0x11);
  delay(120);
  lcdCmd(0x3A);
  lcdData(0x55);
  lcdCmd(0x36);
  lcdData(0x00);

  lcdCmd(0xB2);
  lcdData(0x0C); lcdData(0x0C); lcdData(0x00); lcdData(0x33); lcdData(0x33);
  lcdCmd(0xB7); lcdData(0x35);
  lcdCmd(0xBB); lcdData(0x19);
  lcdCmd(0xC0); lcdData(0x2C);
  lcdCmd(0xC2); lcdData(0x01);
  lcdCmd(0xC3); lcdData(0x12);
  lcdCmd(0xC4); lcdData(0x20);
  lcdCmd(0xC6); lcdData(0x0F);
  lcdCmd(0xD0); lcdData(0xA4); lcdData(0xA1);

  lcdCmd(0xE0);
  lcdData(0xD0); lcdData(0x04); lcdData(0x0D); lcdData(0x11); lcdData(0x13);
  lcdData(0x2B); lcdData(0x3F); lcdData(0x54); lcdData(0x4C); lcdData(0x18);
  lcdData(0x0D); lcdData(0x0B); lcdData(0x1F); lcdData(0x23);

  lcdCmd(0xE1);
  lcdData(0xD0); lcdData(0x04); lcdData(0x0C); lcdData(0x11); lcdData(0x13);
  lcdData(0x2C); lcdData(0x3F); lcdData(0x44); lcdData(0x51); lcdData(0x2F);
  lcdData(0x1F); lcdData(0x1F); lcdData(0x20); lcdData(0x23);

  lcdCmd(0x21);
  lcdCmd(0x29);
  delay(20);
}

uint16_t rotateCW(uint16_t mask) {
  uint16_t out = 0;
  for (int r = 0; r < 4; ++r) {
    for (int c = 0; c < 4; ++c) {
      if (mask & (1u << (r * 4 + c))) {
        out |= (1u << (c * 4 + (3 - r)));
      }
    }
  }
  return out;
}

void initShapes() {
  const uint16_t base[7] = {
    0x00F0, // I
    0x0066, // O
    0x0270, // T
    0x0360, // S
    0x0630, // Z
    0x0470, // J
    0x0170  // L
  };
  for (int t = 0; t < 7; ++t) {
    rotShape[t][0] = base[t];
    for (int r = 1; r < 4; ++r) {
      rotShape[t][r] = rotateCW(rotShape[t][r - 1]);
    }
  }
}

uint8_t nextFromBag() {
  if (bagPos >= 7) {
    for (int i = 0; i < 7; ++i) bag[i] = (uint8_t)i;
    for (int i = 6; i > 0; --i) {
      int j = (int)(esp_random() % (uint32_t)(i + 1));
      uint8_t tmp = bag[i];
      bag[i] = bag[j];
      bag[j] = tmp;
    }
    bagPos = 0;
  }
  return bag[bagPos++];
}

bool collides(uint8_t type, uint8_t rot, int px, int py) {
  uint16_t mask = rotShape[type][rot & 3];
  for (int r = 0; r < 4; ++r) {
    for (int c = 0; c < 4; ++c) {
      if (!(mask & (1u << (r * 4 + c)))) continue;
      int bx = px + c;
      int by = py + r;
      if (bx < 0 || bx >= BOARD_W || by >= BOARD_H) return true;
      if (by >= 0 && board[by][bx] != 0) return true;
    }
  }
  return false;
}

void drawPiece() {
  uint16_t mask = rotShape[curType][curRot & 3];
  for (int r = 0; r < 4; ++r) {
    for (int c = 0; c < 4; ++c) {
      if (!(mask & (1u << (r * 4 + c)))) continue;
      int by = curY + r;
      if (by < 0) continue;
      drawCell(BOARD_X + (curX + c) * CELL, BOARD_Y + by * CELL, PIECE_COLOR[curType + 1]);
    }
  }
}

void erasePiece() {
  uint16_t mask = rotShape[curType][curRot & 3];
  for (int r = 0; r < 4; ++r) {
    for (int c = 0; c < 4; ++c) {
      if (!(mask & (1u << (r * 4 + c)))) continue;
      int by = curY + r;
      if (by < 0) continue;
      drawCell(BOARD_X + (curX + c) * CELL, BOARD_Y + by * CELL, COL_BG);
    }
  }
}

void drawBoardAll() {
  for (int r = 0; r < BOARD_H; ++r) {
    for (int c = 0; c < BOARD_W; ++c) {
      uint8_t v = board[r][c];
      drawCell(BOARD_X + c * CELL, BOARD_Y + r * CELL, v ? PIECE_COLOR[v] : COL_BG);
    }
  }
}

void drawMiniPiece(uint8_t type, int x, int y) {
  fillRect(x, y, 14, 14, COL_BG);
  uint16_t mask = rotShape[type][0];
  for (int r = 0; r < 4; ++r) {
    for (int c = 0; c < 4; ++c) {
      if (mask & (1u << (r * 4 + c))) {
        fillRect(x + c * 3, y + r * 3, 3, 3, PIECE_COLOR[type + 1]);
      }
    }
  }
}

void drawStatus() {
  fillRect(0, 0, LCD_W, BOARD_Y, COL_BG);
  char buf[32];
  snprintf(buf, sizeof(buf), "S %05lu L %02u C %03u",
           (unsigned long)score, (unsigned)level, (unsigned)lines);
  drawText(2, 5, buf, COL_TEXT, COL_BG, 1);
  drawMiniPiece(nextType, 154, 2);
}

void drawTitle() {
  fillScreen(COL_BG);
  drawTextCentered(52, "TETRIS", COL_ACCENT, COL_BG, 4);
  drawTextCentered(120, "PRESS CENTER", COL_TEXT, COL_BG, 1);
  drawTextCentered(150, "L/R MOVE  UP ROTATE", COL_DIM, COL_BG, 1);
  drawTextCentered(166, "DOWN SOFT  MID HARD", COL_DIM, COL_BG, 1);
  drawTextCentered(182, "MID HOLD PAUSE", COL_DIM, COL_BG, 1);
  fillRect(20, 220, 130, 2, COL_GRID);
}

void drawPauseOverlay() {
  fillRect(BOARD_X, BOARD_Y + 105, BOARD_W * CELL, 60, COL_BG);
  drawTextCentered(BOARD_Y + 115, "PAUSED", COL_WARN, COL_BG, 2);
  drawTextCentered(BOARD_Y + 142, "CENTER RESUME", COL_TEXT, COL_BG, 1);
}

void drawGameOverOverlay() {
  fillRect(BOARD_X, BOARD_Y + 85, BOARD_W * CELL, 95, COL_BG);
  drawTextCentered(BOARD_Y + 95, "GAME OVER", COL_WARN, COL_BG, 2);
  char buf[24];
  snprintf(buf, sizeof(buf), "SCORE %05lu", (unsigned long)score);
  drawTextCentered(BOARD_Y + 122, buf, COL_TEXT, COL_BG, 1);
  drawTextCentered(BOARD_Y + 142, "CENTER AGAIN", COL_DIM, COL_BG, 1);
}

void startGame() {
  memset(board, 0, sizeof(board));
  score = 0;
  lines = 0;
  level = 1;
  bagPos = 7;
  curType = nextFromBag();
  nextType = nextFromBag();
  curX = 3;
  curY = 0;
  curRot = 0;
  state = PLAYING;
  fillScreen(COL_BG);
  drawStatus();
  drawBoardAll();
  spawnPiece();
  lastFallMs = millis();
  lastStatusMs = lastFallMs;
  statusDirty = false;
  beep(880, 250);
}

void spawnPiece() {
  curX = 3;
  curY = 0;
  curRot = 0;
  if (collides(curType, curRot, curX, curY)) {
    gameOver();
    return;
  }
  drawPiece();
}

int clearLines() {
  int cleared = 0;
  int r = BOARD_H - 1;
  while (r >= 0) {
    bool full = true;
    for (int c = 0; c < BOARD_W; ++c) {
      if (board[r][c] == 0) { full = false; break; }
    }
    if (full) {
      for (int rr = r; rr > 0; --rr) {
        memcpy(board[rr], board[rr - 1], BOARD_W);
      }
      memset(board[0], 0, BOARD_W);
      ++cleared;
    } else {
      --r;
    }
  }
  return cleared;
}

void lockPiece() {
  uint16_t mask = rotShape[curType][curRot & 3];
  bool above = false;
  for (int r = 0; r < 4; ++r) {
    for (int c = 0; c < 4; ++c) {
      if (!(mask & (1u << (r * 4 + c)))) continue;
      int by = curY + r;
      int bx = curX + c;
      if (by < 0) {
        above = true;
      } else if (by < BOARD_H && bx >= 0 && bx < BOARD_W) {
        board[by][bx] = (uint8_t)(curType + 1);
      }
    }
  }
  if (above) {
    gameOver();
    return;
  }

  int cleared = clearLines();
  if (cleared > 0) {
    static const uint16_t lineScore[5] = {0, 100, 300, 500, 800};
    score += (uint32_t)lineScore[cleared] * level;
    lines += (uint16_t)cleared;
    uint8_t newLevel = (uint8_t)(1 + lines / 10);
    if (newLevel > level) level = newLevel;
    statusDirty = true;
    drawBoardAll();
    beep(1200, 160);
  }

  curType = nextType;
  nextType = nextFromBag();
  spawnPiece();
  lastFallMs = millis();
}

bool stepDown(bool awardPoint) {
  if (!collides(curType, curRot, curX, curY + 1)) {
    erasePiece();
    ++curY;
    drawPiece();
    if (awardPoint) {
      ++score;
      statusDirty = true;
    }
    return true;
  }
  lockPiece();
  return false;
}

void moveHorizontal(int dx) {
  if (!collides(curType, curRot, curX + dx, curY)) {
    erasePiece();
    curX += dx;
    drawPiece();
  }
}

void rotatePiece() {
  uint8_t nr = (uint8_t)((curRot + 1) & 3);
  static const int kickX[8] = {0, -1, 1, -2, 2, 0, -1, 1};
  static const int kickY[8] = {0, 0, 0, 0, 0, -1, -1, -1};
  for (int i = 0; i < 8; ++i) {
    int nx = curX + kickX[i];
    int ny = curY + kickY[i];
    if (!collides(curType, nr, nx, ny)) {
      erasePiece();
      curRot = nr;
      curX = nx;
      curY = ny;
      drawPiece();
      return;
    }
  }
}

void hardDrop() {
  erasePiece();
  int dist = 0;
  while (!collides(curType, curRot, curX, curY + 1)) {
    ++curY;
    ++dist;
  }
  drawPiece();
  score += (uint32_t)dist * 2;
  statusDirty = true;
  lockPiece();
  lastFallMs = millis();
}

void gameOver() {
  state = GAMEOVER;
  drawGameOverOverlay();
  beep(220, 500);
}

int fallIntervalMs() {
  int ms = 800 - (int)(level - 1) * 60;
  if (ms < 100) ms = 100;
  return ms;
}

void pauseGame() {
  if (state != PLAYING) return;
  state = PAUSED;
  drawPauseOverlay();
  beep(660, 300);
}

void resumeGame() {
  if (state != PAUSED) return;
  state = PLAYING;
  fillScreen(COL_BG);
  drawStatus();
  drawBoardAll();
  drawPiece();
  lastFallMs = millis();
  lastStatusMs = lastFallMs;
  statusDirty = false;
  beep(880, 160);
}

void shortCenter() {
  if (state == TITLE || state == GAMEOVER) {
    startGame();
  } else if (state == PLAYING) {
    hardDrop();
  } else if (state == PAUSED) {
    resumeGame();
  }
}

void longCenter() {
  if (state == TITLE || state == GAMEOVER) {
    startGame();
  } else if (state == PLAYING) {
    pauseGame();
  } else if (state == PAUSED) {
    resumeGame();
  }
}

void beep(uint16_t freq, uint16_t ms) {
  ledcWriteTone(PIN_BUZZER, freq);
  toneActive = true;
  toneEndMs = millis() + ms;
}

void updateBeep(uint32_t now) {
  if (toneActive && (int32_t)(now - toneEndMs) >= 0) {
    ledcWrite(PIN_BUZZER, 255);
    toneActive = false;
  }
}

int pollButton(bool rawNow, Button &b, uint32_t now) {
  bool raw = rawNow;
  if (raw != b.raw) {
    b.raw = raw;
    b.changedAt = now;
  }
  if ((uint32_t)(now - b.changedAt) >= 20 && b.stable != b.raw) {
    b.stable = b.raw;
    return b.stable ? 1 : 0;
  }
  return -1;
}

void handleButtons(uint32_t now) {
  int e = pollButton(digitalRead(PIN_BTN_LEFT) == LOW, btnLeft, now);
  if (e == 1 && state == PLAYING) {
    moveHorizontal(-1);
    btnLeft.nextRepeat = now + 170;
  }
  if (btnLeft.stable && state == PLAYING && (int32_t)(now - btnLeft.nextRepeat) >= 0) {
    moveHorizontal(-1);
    btnLeft.nextRepeat = now + 60;
  }

  e = pollButton(digitalRead(PIN_BTN_RIGHT) == LOW, btnRight, now);
  if (e == 1 && state == PLAYING) {
    moveHorizontal(1);
    btnRight.nextRepeat = now + 170;
  }
  if (btnRight.stable && state == PLAYING && (int32_t)(now - btnRight.nextRepeat) >= 0) {
    moveHorizontal(1);
    btnRight.nextRepeat = now + 60;
  }

  e = pollButton(digitalRead(PIN_BTN_ROTATE) == LOW, btnRotate, now);
  if (e == 1 && state == PLAYING) {
    rotatePiece();
  }

  e = pollButton(digitalRead(PIN_BTN_DOWN) == LOW, btnDown, now);
  if (e == 1 && state == PLAYING) {
    stepDown(true);
    btnDown.nextRepeat = now + 170;
  }
  if (btnDown.stable && state == PLAYING && (int32_t)(now - btnDown.nextRepeat) >= 0) {
    stepDown(true);
    btnDown.nextRepeat = now + 50;
  }

  e = pollButton(digitalRead(PIN_BTN_CENTER) == LOW, btnCenter, now);
  if (e == 1) {
    btnCenter.pressAt = now;
    btnCenter.longHandled = false;
  }
  if (btnCenter.stable && !btnCenter.longHandled && (uint32_t)(now - btnCenter.pressAt) >= 700) {
    btnCenter.longHandled = true;
    longCenter();
  }
  if (e == 0 && !btnCenter.longHandled) {
    shortCenter();
  }
  if (e == 0) {
    btnCenter.longHandled = false;
  }
}
