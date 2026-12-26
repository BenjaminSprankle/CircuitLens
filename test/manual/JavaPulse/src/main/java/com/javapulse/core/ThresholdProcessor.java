package com.javapulse.core;

import java.util.List;

public class ThresholdProcessor implements Processor<Integer> {
    private final int scale;

    public ThresholdProcessor() {
        this(2);
    }

    public ThresholdProcessor(int scale) {
        this.scale = scale;
    }

    @Override
    public Integer process(Integer input) {
        return compute(input);
    }

    public int compute(int value) {
        return value * scale;
    }

    public int compute(int value, int offset) {
        return value * scale + offset;
    }

    public int sumPositive(List<Integer> values) {
        return values.stream()
                .filter(v -> v > 0)
                .mapToInt(this::compute)
                .sum();
    }
}
