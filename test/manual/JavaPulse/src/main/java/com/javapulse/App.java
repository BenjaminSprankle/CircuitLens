package com.javapulse;

import com.javapulse.core.Processor;
import com.javapulse.core.ThresholdProcessor;
import java.util.List;

public class App {
    public static void main(String[] args) {
        ThresholdProcessor processor = new ThresholdProcessor(3);
        Processor<Integer> ifaceRef = processor;
        int total = processor.sumPositive(List.of(2, -1, 5));
        int adjusted = processor.compute(total, 4);
        int viaIface = ifaceRef.process(adjusted);
        System.out.println("JavaPulse result: " + viaIface);
    }
}
