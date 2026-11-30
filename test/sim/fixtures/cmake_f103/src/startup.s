    .syntax unified
    .cpu cortex-m3
    .thumb
    .section .vectors, "a"
    .word _stack_top
    .word reset
    .text
    .thumb_func
    .global reset
reset:
    bl main
hang:
    b hang
