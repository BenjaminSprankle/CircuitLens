package com.javapulse.core;

public interface Processor<T> {
    T process(T input);
}
