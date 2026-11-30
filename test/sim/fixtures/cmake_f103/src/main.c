/* 裸机：寄存器配 GPIOC13 和 USART1，打一行问候后翻转 PC13。SystemCoreClock 是 CMSIS 约定的符号，iterb 靠它读时钟 */
#include <stdint.h>

#define REG(addr) (*(volatile uint32_t *)(addr))
#define RCC_APB2ENR REG(0x40021018)
#define GPIOA_CRH REG(0x40010804)
#define GPIOC_CRH REG(0x40011004)
#define GPIOC_BSRR REG(0x40011010)
#define USART1_SR REG(0x40013800)
#define USART1_DR REG(0x40013804)
#define USART1_BRR REG(0x40013808)
#define USART1_CR1 REG(0x4001380C)

volatile uint32_t SystemCoreClock;

static void print(const char *text) {
  for (; *text; text++) {
    while (!(USART1_SR & (1u << 7))) {}
    USART1_DR = (uint32_t)*text;
  }
}

int main(void) {
  SystemCoreClock = 8000000;
  RCC_APB2ENR |= (1u << 14) | (1u << 4) | (1u << 2);
  GPIOA_CRH = (GPIOA_CRH & ~(0xFu << 4)) | (0xBu << 4);
  GPIOC_CRH = (GPIOC_CRH & ~(0xFu << 20)) | (0x2u << 20);
  USART1_BRR = SystemCoreClock / 115200;
  USART1_CR1 = (1u << 13) | (1u << 3);
  print(GREETING "\r\n");
  for (;;) {
    GPIOC_BSRR = 1u << 13;
    for (volatile uint32_t i = 0; i < 2000; i++) {}
    GPIOC_BSRR = 1u << (13 + 16);
    for (volatile uint32_t i = 0; i < 2000; i++) {}
  }
}
