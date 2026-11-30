// CubeMX 工程的标准串口写法，用 HAL 直接驱动 USART1：接收走 DMA + 空闲中断，发送走 DMA，第二段从发送完成中断里接着发
// 引脚和 DMA 通道是两代芯片的差异，其余一样
#if defined(STM32F1xx)
#define RX_DMA DMA1_Channel5
#define TX_DMA DMA1_Channel4
#define RX_IRQ DMA1_Channel5_IRQn
#define TX_IRQ DMA1_Channel4_IRQn
#define RX_HANDLER DMA1_Channel5_IRQHandler
#define TX_HANDLER DMA1_Channel4_IRQHandler
#define DMA_CLOCK __HAL_RCC_DMA1_CLK_ENABLE
#else
#define RX_DMA DMA2_Stream2
#define TX_DMA DMA2_Stream7
#define RX_IRQ DMA2_Stream2_IRQn
#define TX_IRQ DMA2_Stream7_IRQn
#define RX_HANDLER DMA2_Stream2_IRQHandler
#define TX_HANDLER DMA2_Stream7_IRQHandler
#define DMA_CLOCK __HAL_RCC_DMA2_CLK_ENABLE
#endif

UART_HandleTypeDef uart;
DMA_HandleTypeDef rx, tx;
uint8_t received[64];
char line[80];
volatile uint16_t lineLength = 0;
volatile bool pendingTail = false;
volatile uint32_t answered = 0;

extern "C" void RX_HANDLER(void) { HAL_DMA_IRQHandler(&rx); }
extern "C" void TX_HANDLER(void) { HAL_DMA_IRQHandler(&tx); }
extern "C" void USART1_IRQHandler(void) { HAL_UART_IRQHandler(&uart); }

extern "C" void HAL_UARTEx_RxEventCallback(UART_HandleTypeDef *huart, uint16_t size) {
  memcpy(line, received, size);
  lineLength = size;
  HAL_UARTEx_ReceiveToIdle_DMA(&uart, received, sizeof(received));
}

extern "C" void HAL_UART_TxCpltCallback(UART_HandleTypeDef *huart) {
  if (!pendingTail) { answered = answered + 1; return; }
  pendingTail = false;
  HAL_UART_Transmit_DMA(&uart, (uint8_t *)line, lineLength);
}

void linkDma(DMA_HandleTypeDef &dma, decltype(RX_DMA) instance, uint32_t direction, uint32_t increment) {
  dma.Instance = instance;
#if !defined(STM32F1xx)
  dma.Init.Channel = DMA_CHANNEL_4;
  dma.Init.FIFOMode = DMA_FIFOMODE_DISABLE;
#endif
  dma.Init.Direction = direction;
  dma.Init.PeriphInc = DMA_PINC_DISABLE;
  dma.Init.MemInc = increment;
  dma.Init.PeriphDataAlignment = DMA_PDATAALIGN_BYTE;
  dma.Init.MemDataAlignment = DMA_MDATAALIGN_BYTE;
  dma.Init.Mode = DMA_NORMAL;
  dma.Init.Priority = DMA_PRIORITY_LOW;
  HAL_DMA_Init(&dma);
}

void setup() {
  __HAL_RCC_GPIOA_CLK_ENABLE();
  __HAL_RCC_USART1_CLK_ENABLE();
  DMA_CLOCK();
  GPIO_InitTypeDef pins = {};
  pins.Pin = GPIO_PIN_9 | GPIO_PIN_10;
  pins.Speed = GPIO_SPEED_FREQ_HIGH;
#if defined(STM32F1xx)
  pins.Pin = GPIO_PIN_9;
  pins.Mode = GPIO_MODE_AF_PP;
  HAL_GPIO_Init(GPIOA, &pins);
  pins.Pin = GPIO_PIN_10;
  pins.Mode = GPIO_MODE_INPUT;
#else
  pins.Mode = GPIO_MODE_AF_PP;
  pins.Alternate = GPIO_AF7_USART1;
#endif
  HAL_GPIO_Init(GPIOA, &pins);
  uart.Instance = USART1;
  uart.Init.BaudRate = 115200;
  uart.Init.WordLength = UART_WORDLENGTH_8B;
  uart.Init.StopBits = UART_STOPBITS_1;
  uart.Init.Parity = UART_PARITY_NONE;
  uart.Init.Mode = UART_MODE_TX_RX;
  uart.Init.HwFlowCtl = UART_HWCONTROL_NONE;
  uart.Init.OverSampling = UART_OVERSAMPLING_16;
  HAL_UART_Init(&uart);
  linkDma(rx, RX_DMA, DMA_PERIPH_TO_MEMORY, DMA_MINC_ENABLE);
  linkDma(tx, TX_DMA, DMA_MEMORY_TO_PERIPH, DMA_MINC_ENABLE);
  __HAL_LINKDMA(&uart, hdmarx, rx);
  __HAL_LINKDMA(&uart, hdmatx, tx);
  HAL_NVIC_SetPriority(RX_IRQ, 5, 0);
  HAL_NVIC_EnableIRQ(RX_IRQ);
  HAL_NVIC_SetPriority(TX_IRQ, 5, 0);
  HAL_NVIC_EnableIRQ(TX_IRQ);
  HAL_NVIC_SetPriority(USART1_IRQn, 5, 0);
  HAL_NVIC_EnableIRQ(USART1_IRQn);
  HAL_UARTEx_ReceiveToIdle_DMA(&uart, received, sizeof(received));
  HAL_UART_Transmit(&uart, (uint8_t *)"ready\r\n", 7, 100);
}

void loop() {
  if (lineLength == 0 || uart.gState != HAL_UART_STATE_READY) return;
  pendingTail = true;
  HAL_UART_Transmit_DMA(&uart, (uint8_t *)"echo:", 5);
  while (pendingTail || uart.gState != HAL_UART_STATE_READY) {}
  lineLength = 0;
}
