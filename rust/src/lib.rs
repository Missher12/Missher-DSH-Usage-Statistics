//! Merge privacy-minimal usage rows in their original order.

use std::cell::RefCell;

const INPUT_CAPACITY: usize = 4096;
const SUMMARY_FIELDS: usize = 8;
const HOURS_PER_DAY: usize = 24;

struct UsageTotals {
    // Input, output, cache read/write, valid/missing samples, completed turns,
    // and max completed-turn duration. f64 matches JS addition/rounding.
    summary: [f64; SUMMARY_FIELDS],
    hours: [f64; HOURS_PER_DAY],
    days: Vec<[f64; 3]>,
    names: Vec<f64>,
    result: Vec<f64>,
}

impl UsageTotals {
    const fn new() -> Self {
        Self {
            summary: [0.0; SUMMARY_FIELDS],
            hours: [0.0; HOURS_PER_DAY],
            days: Vec::new(),
            names: Vec::new(),
            result: Vec::new(),
        }
    }

    /// Layout shared with rust-aggregate.ts. Each record fits within one batch.
    fn merge(&mut self, mut input: &[f64]) {
        while let Some((&kind, fields)) = input.split_first() {
            input = match kind {
                0.0 => {
                    let (summary, next) = fields.split_at(SUMMARY_FIELDS);
                    for (total, value) in self.summary[..7].iter_mut().zip(summary) {
                        *total += value;
                    }
                    self.summary[7] = self.summary[7].max(summary[7]);
                    next
                }
                1.0 => {
                    let (day, next) = fields.split_at(4);
                    let bucket = bucket(&mut self.days, day[0] as usize);
                    // Human messages, tokens, tool calls.
                    for (total, value) in bucket.iter_mut().zip(&day[1..]) {
                        *total += value;
                    }
                    next
                }
                2.0 => {
                    let (hour, next) = fields.split_at(2);
                    self.hours[hour[0] as usize] += hour[1];
                    next
                }
                3.0 => {
                    let (named, next) = fields.split_at(2);
                    *bucket(&mut self.names, named[0] as usize) += named[1];
                    next
                }
                _ => panic!("unknown usage record"),
            };
        }
    }

    fn result_buffer(&mut self) -> *const f64 {
        self.result.clear();
        self.result.extend_from_slice(&self.summary);
        self.result.extend_from_slice(&self.hours);
        self.result.extend(self.days.iter().flatten().copied());
        self.result.extend_from_slice(&self.names);
        self.result.as_ptr()
    }
}

/// IDs are assigned on first encounter, so a new ID is always the next index.
fn bucket<T: Default>(buckets: &mut Vec<T>, id: usize) -> &mut T {
    if id == buckets.len() {
        buckets.push(T::default());
    }
    &mut buckets[id]
}

// The Host instantiates the module for each snapshot. No state survives into
// another refresh. The buffers are owned by this instance, including on error.
thread_local! {
    static INPUT: RefCell<[f64; INPUT_CAPACITY]> = const { RefCell::new([0.0; INPUT_CAPACITY]) };
    static TOTALS: RefCell<UsageTotals> = const { RefCell::new(UsageTotals::new()) };
}

#[unsafe(no_mangle)]
pub extern "C" fn usage_abi_version() -> u32 {
    1
}

#[unsafe(no_mangle)]
pub extern "C" fn usage_input_capacity() -> usize {
    INPUT_CAPACITY
}

#[unsafe(no_mangle)]
pub extern "C" fn usage_input_buffer() -> *mut f64 {
    INPUT.with_borrow_mut(|buffer| buffer.as_mut_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn usage_merge(length: usize) {
    INPUT.with_borrow(|buffer| TOTALS.with_borrow_mut(|totals| totals.merge(&buffer[..length])));
}

#[unsafe(no_mangle)]
pub extern "C" fn usage_result_buffer() -> *const f64 {
    TOTALS.with_borrow_mut(UsageTotals::result_buffer)
}
