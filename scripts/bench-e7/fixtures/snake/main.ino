// ===== INCLUDES =====
#include <Wire.h>
#include <Adafruit_GFX.h>
#include <Adafruit_SSD1306.h>
#include <esp_system.h>

// ===== DEFINES =====
#define BTN_RIGHT 4
#define BTN_LEFT 3
#define BTN_DOWN 7
#define BTN_UP 5
#define I2C_SCL 6
#define I2C_SDA 10
#define SCREEN_WIDTH 128
#define SCREEN_HEIGHT 64
#define OLED_ADDR 0x3C
#define GRID_W 32
#define GRID_H 13
#define CELL 4
#define FIELD_Y 10
#define START_STEP_MS 220
#define MIN_STEP_MS 90
#define STEP_DECREASE_MS 8
#define SCORE_PER_FOOD 10
#define MAX_SNAKE (GRID_W * GRID_H)
#define DEBOUNCE_MS 20

// ===== GLOBALS =====
Adafruit_SSD1306 display(SCREEN_WIDTH, SCREEN_HEIGHT, &Wire, -1);

enum GameState { TITLE, PLAYING, GAME_OVER };
GameState gameState = TITLE;

int8_t snakeX[MAX_SNAKE];
int8_t snakeY[MAX_SNAKE];
int snakeLen = 3;
int8_t dirX = 1;
int8_t dirY = 0;
int8_t nextX = 1;
int8_t nextY = 0;
int8_t foodX = 0;
int8_t foodY = 0;
int score = 0;
unsigned long lastStepMs = 0;
unsigned long stepInterval = START_STEP_MS;
bool firstFood = true;

struct BtnState {
  uint8_t pin;
  bool lastRaw;
  bool stable;
  unsigned long changedMs;
};

BtnState btnUp = {BTN_UP, true, false, 0};
BtnState btnDown = {BTN_DOWN, true, false, 0};
BtnState btnLeft = {BTN_LEFT, true, false, 0};
BtnState btnRight = {BTN_RIGHT, true, false, 0};

// ===== DECLARATIONS =====
bool buttonPressed(BtnState &b);
void drawCell(int8_t gx, int8_t gy, uint16_t color);
void drawFood();
void drawHUD();
void drawFieldFull();
void showTitle();
void startGame();
void spawnFood();
void gameOver();
void moveSnake();
void handleInput(bool up, bool down, bool left, bool right);

// ===== SETUP =====
void setup() {
  pinMode(BTN_UP, INPUT_PULLUP);
  pinMode(BTN_DOWN, INPUT_PULLUP);
  pinMode(BTN_LEFT, INPUT_PULLUP);
  pinMode(BTN_RIGHT, INPUT_PULLUP);

  Wire.begin(I2C_SDA, I2C_SCL);
  display.begin(SSD1306_SWITCHCAPVCC, OLED_ADDR);
  display.clearDisplay();
  display.display();

  randomSeed(esp_random());
  showTitle();
}

// ===== LOOP =====
void loop() {
  bool up = buttonPressed(btnUp);
  bool down = buttonPressed(btnDown);
  bool left = buttonPressed(btnLeft);
  bool right = buttonPressed(btnRight);

  handleInput(up, down, left, right);

  if (gameState == PLAYING && millis() - lastStepMs >= stepInterval) {
    lastStepMs = millis();
    moveSnake();
  }
}

// ===== FUNCTIONS =====
bool buttonPressed(BtnState &b) {
  bool raw = (digitalRead(b.pin) == LOW);
  if (raw != b.lastRaw) {
    b.lastRaw = raw;
    b.changedMs = millis();
  }
  if (millis() - b.changedMs >= DEBOUNCE_MS && raw != b.stable) {
    b.stable = raw;
    if (b.stable) {
      return true;
    }
  }
  return false;
}

void drawCell(int8_t gx, int8_t gy, uint16_t color) {
  display.fillRect(gx * CELL, FIELD_Y + gy * CELL, CELL, CELL, color);
}

void drawFood() {
  display.fillRect(foodX * CELL + 1, FIELD_Y + foodY * CELL + 1, 2, 2, WHITE);
}

void drawHUD() {
  display.fillRect(0, 0, SCREEN_WIDTH, FIELD_Y - 1, BLACK);
  display.setTextSize(1);
  display.setTextColor(WHITE);
  display.setCursor(2, 0);
  display.print("SCORE ");
  display.print(score);
}

void drawFieldFull() {
  display.clearDisplay();
  drawHUD();
  for (int i = 0; i < snakeLen; i++) {
    drawCell(snakeX[i], snakeY[i], WHITE);
  }
  drawFood();
  display.display();
}

void showTitle() {
  gameState = TITLE;
  display.clearDisplay();
  display.setTextColor(WHITE);
  display.setTextSize(3);
  display.setCursor(19, 8);
  display.print("SNAKE");
  display.setTextSize(1);
  display.setCursor(31, 38);
  display.print("PRESS D-PAD");
  display.setCursor(40, 50);
  display.print("TO START");
  display.display();
}

void startGame() {
  gameState = PLAYING;
  snakeLen = 3;
  dirX = 1;
  dirY = 0;
  nextX = 1;
  nextY = 0;
  snakeX[0] = 16;
  snakeY[0] = 6;
  snakeX[1] = 15;
  snakeY[1] = 6;
  snakeX[2] = 14;
  snakeY[2] = 6;
  score = 0;
  stepInterval = START_STEP_MS;
  firstFood = true;
  spawnFood();
  lastStepMs = millis();
  drawFieldFull();
}

void spawnFood() {
  if (firstFood) {
    firstFood = false;
    foodX = snakeX[0] + 4;
    foodY = snakeY[0];
    if (foodX >= GRID_W) {
      foodX = GRID_W - 2;
    }
    return;
  }

  for (int tries = 0; tries < 400; tries++) {
    int8_t fx = (int8_t)random(0, GRID_W);
    int8_t fy = (int8_t)random(0, GRID_H);
    bool used = false;
    for (int i = 0; i < snakeLen; i++) {
      if (snakeX[i] == fx && snakeY[i] == fy) {
        used = true;
        break;
      }
    }
    if (!used) {
      foodX = fx;
      foodY = fy;
      return;
    }
  }

  for (int8_t y = 0; y < GRID_H; y++) {
    for (int8_t x = 0; x < GRID_W; x++) {
      bool used = false;
      for (int i = 0; i < snakeLen; i++) {
        if (snakeX[i] == x && snakeY[i] == y) {
          used = true;
          break;
        }
      }
      if (!used) {
        foodX = x;
        foodY = y;
        return;
      }
    }
  }
}

void gameOver() {
  gameState = GAME_OVER;
  display.clearDisplay();
  display.setTextColor(WHITE);
  display.setTextSize(2);
  display.setCursor(10, 6);
  display.print("GAME OVER");
  display.setTextSize(1);
  display.setCursor(10, 30);
  display.print("SCORE ");
  display.print(score);
  display.setCursor(31, 44);
  display.print("PRESS D-PAD");
  display.setCursor(37, 56);
  display.print("TO RESTART");
  display.display();
}

void moveSnake() {
  if (!(nextX == -dirX && nextY == -dirY)) {
    dirX = nextX;
    dirY = nextY;
  }

  int8_t nx = snakeX[0] + dirX;
  int8_t ny = snakeY[0] + dirY;

  if (nx < 0 || nx >= GRID_W || ny < 0 || ny >= GRID_H) {
    gameOver();
    return;
  }

  bool eating = (nx == foodX && ny == foodY);
  int limit = eating ? snakeLen : snakeLen - 1;
  for (int i = 0; i < limit; i++) {
    if (snakeX[i] == nx && snakeY[i] == ny) {
      gameOver();
      return;
    }
  }

  if (!eating) {
    drawCell(snakeX[snakeLen - 1], snakeY[snakeLen - 1], BLACK);
  } else if (snakeLen < MAX_SNAKE) {
    snakeLen++;
  }

  for (int i = snakeLen - 1; i > 0; i--) {
    snakeX[i] = snakeX[i - 1];
    snakeY[i] = snakeY[i - 1];
  }
  snakeX[0] = nx;
  snakeY[0] = ny;
  drawCell(nx, ny, WHITE);

  if (eating) {
    score += SCORE_PER_FOOD;
    unsigned long dec = (unsigned long)(score / SCORE_PER_FOOD) * STEP_DECREASE_MS;
    if (dec >= START_STEP_MS - MIN_STEP_MS) {
      stepInterval = MIN_STEP_MS;
    } else {
      stepInterval = START_STEP_MS - dec;
    }
    drawHUD();
    spawnFood();
    drawFood();
  }

  display.display();
}

void handleInput(bool up, bool down, bool left, bool right) {
  if (gameState == TITLE || gameState == GAME_OVER) {
    if (up || down || left || right) {
      startGame();
    }
    return;
  }

  if (gameState == PLAYING) {
    if (up && dirY != 1) {
      nextX = 0;
      nextY = -1;
    }
    if (down && dirY != -1) {
      nextX = 0;
      nextY = 1;
    }
    if (left && dirX != 1) {
      nextX = -1;
      nextY = 0;
    }
    if (right && dirX != -1) {
      nextX = 1;
      nextY = 0;
    }
  }
}
