package io.github.drukoz.gtnhplanner.export.nei;

import java.io.IOException;
import java.io.StringWriter;
import java.util.List;

import com.google.gson.stream.JsonWriter;

/**
 * The canonical JSON lines of the dump: fields in a fixed order, numbers as Gson writes them, so two dumps of one
 * pack give the same bytes and a recipe's text is its dedup key and its sort key.
 */
public final class NeiJson {

    public static final String FORMAT = "gtnh-planner-nei/1";

    private NeiJson() {}

    /**
     * One {@code nei-recipes.jsonl.gz} line: {@code handler}, the item slots (chance omitted at 10000), the
     * {@code inAlt} alternatives when the recipe has any, the fluid slots, and the GT rates when the cached recipe
     * carried a GT recipe.
     */
    public static String recipe(String handler, NeiSlots.RecipeSlots s, GtReflect.Rates rates) {
        StringWriter sw = new StringWriter(256);
        JsonWriter w = new JsonWriter(sw);
        try {
            w.beginObject();
            w.name("handler").value(handler);
            w.name("in").beginArray();
            itemSlots(w, s.in);
            w.endArray();
            if (s.hasInAlt()) {
                w.name("inAlt").beginArray();
                for (List<NeiSlots.ItemSlot> alt : s.inAlt) {
                    if (alt == null) {
                        w.nullValue();
                    } else {
                        w.beginArray();
                        itemSlots(w, alt);
                        w.endArray();
                    }
                }
                w.endArray();
            }
            w.name("out").beginArray();
            itemSlots(w, s.out);
            w.endArray();
            w.name("fin").beginArray();
            fluidSlots(w, s.fin);
            w.endArray();
            w.name("fout").beginArray();
            fluidSlots(w, s.fout);
            w.endArray();
            if (rates != null) {
                if (rates.eut != null) w.name("eut").value(rates.eut.intValue());
                if (rates.duration != null) w.name("dur").value(rates.duration.intValue());
                if (rates.specialValue != null) w.name("sv").value(rates.specialValue.intValue());
            }
            w.endObject();
            w.close();
        } catch (IOException e) {
            throw new IllegalStateException(e); // a StringWriter never fails
        }
        return sw.toString();
    }

    private static void itemSlots(JsonWriter w, List<NeiSlots.ItemSlot> slots) throws IOException {
        for (NeiSlots.ItemSlot slot : slots) {
            w.beginArray().value(slot.item).value(slot.amount);
            if (slot.chance != NeiSlots.CHANCE_FULL) w.value(slot.chance);
            w.endArray();
        }
    }

    private static void fluidSlots(JsonWriter w, List<NeiSlots.FluidSlot> slots) throws IOException {
        for (NeiSlots.FluidSlot slot : slots) {
            w.beginArray().value(slot.fluid).value(slot.litres);
            if (slot.chance != NeiSlots.CHANCE_FULL) w.value(slot.chance);
            w.endArray();
        }
    }
}
