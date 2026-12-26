package com.javapulse;

import com.javapulse.core.ThresholdProcessor;

public class ExceptionDemo {
    public static int validateSignal(int reading) {
        if (reading < 0) {
            throw new PulseException("Negative sensor reading: " + reading);
        }
        ThresholdProcessor processor = new ThresholdProcessor(2);
        return processor.compute(reading);
    }

    public static void main(String[] args) {
        int ok = validateSignal(12);
        System.out.println("Validated: " + ok);
        // Intentional uncaught exception for F5 Java debugger stop proof:
        validateSignal(-5);
    }
}
